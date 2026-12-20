import { afterEach, describe, expect, it } from "vitest";
import { SPACES_SKILL_ID, SPACES_SKILL_NAME } from "../src/skills/builtins.ts";
import { sayAndSettle, tool } from "./helpers/approvals.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, settled, stepPayloads } from "./helpers/sessions.ts";
import { toolResults } from "./helpers/web.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

function sectionsOf(payload: string): Map<string, string> {
  const shown = new Map<string, string>();
  const body = JSON.parse(payload) as { messages: { role: string; sections?: Record<string, string | null> }[] };
  for (const m of body.messages) {
    if (m.role !== "system" || !m.sections) continue;
    for (const [key, value] of Object.entries(m.sections)) {
      if (value === null) shown.delete(key);
      else shown.set(key, value);
    }
  }
  return shown;
}

describe("Space agent tools, prompt pointer, skill, scoping, and @Space mentions", () => {
  it("supports /demo space creation, validation self-repair, dataOps updates, conflict errors, taint, and rei-spaces skill", async () => {
    server = await startSignedIn();
    const { store, spaces, skills } = server.host.plane;
    const defaultAgent = store.agents.listAgents()[0]!;

    // Built-in rei-spaces skill is registered and gated by capabilities.spaces === "read_write"
    expect(skills.list(defaultAgent.id).some((s) => s.id === SPACES_SKILL_ID && s.name === SPACES_SKILL_NAME)).toBe(
      true,
    );
    const skillData = skills.get(SPACES_SKILL_ID)!;
    expect(skillData.files[0]?.content).toContain("rei:mutate");

    const sessionId = await chat(server);
    // /demo space bad attempts an invalid space_create then repairs cleanly
    await sayAndSettle(server, sessionId, "/demo space bad");
    const listed = spaces.list();
    expect(listed.spaces).toHaveLength(1);
    const spc = listed.spaces[0]!;
    expect(spc.title).toBe("Kyoto Spring Trip");
    expect(spc.pinned).toBe(true);

    // Tainted session updates propagate hadOutsideContent
    store.sessions.addTaint(sessionId, ["external"]);
    await sayAndSettle(
      server,
      sessionId,
      tool("space_update", {
        spaceId: spc.id,
        baseRevision: 1,
        dataOps: [{ op: "set", path: "/summary", value: "Updated via agent tool" }],
        summary: "Updated summary",
      }),
    );
    const afterUpdate = spaces.get(spc.id);
    expect(afterUpdate.space.revision).toBe(2);
    expect(afterUpdate.dataModel.summary).toBe("Updated via agent tool");
    expect(afterUpdate.space.taint).toEqual(["external"]);
    expect(afterUpdate.revisions[0]?.hadOutsideContent).toBe(true);

    // Stale baseRevision fails cleanly and returns latest revision hint
    await sayAndSettle(
      server,
      sessionId,
      tool("space_update", {
        spaceId: spc.id,
        baseRevision: 1,
        dataOps: [{ op: "set", path: "/summary", value: "Stale write" }],
      }),
    );
    const staleOutput = toolResults(server, sessionId)
      .map((r) => r.text)
      .join("\n");
    expect(staleOutput).toContain("Retry with baseRevision: 2");
    expect(spaces.get(spc.id).space.revision).toBe(2);

    // space_read & space_search work
    await sayAndSettle(
      server,
      sessionId,
      `${tool("space_read", { spaceId: spc.id, path: "/summary" })} ${tool("space_search", { query: "Kyoto" })}`,
    );
    expect(
      toolResults(server, sessionId)
        .map((r) => r.text)
        .join("\n"),
    ).toContain("Updated via agent tool");
  });

  it("enforces fine-grained per-agent scoping, anti-leakage, prompt pointers, and @Space mentions", async () => {
    server = await startSignedIn();
    const { spaces } = server.host.plane;
    const sPublic = spaces.create({
      title: "Project Alpha",
      description: "Visible to scoped agent",
      context: { actorKind: "user", actorId: null },
    });
    const sSecret = spaces.create({
      title: "Secret Vault",
      description: "Hidden from scoped agent",
      context: { actorKind: "user", actorId: null },
    });

    // Create scoped agent allowed only sPublic
    const createdAgent = await server.client.post("/api/agents", { name: "Scoped", avatar: "bot:default" });
    expect(createdAgent.status).toBe(200);
    const scopedId = createdAgent.body.agent.id as string;
    const patchRes = await server.client.call("PATCH", `/api/agents/${scopedId}`, {
      body: { allowedSpaceIds: [sPublic.space.id] },
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.agent.allowedSpaceIds).toEqual([sPublic.space.id]);

    const sesRes = await server.client.post("/api/sessions", { agentId: scopedId });
    const scopedChat = sesRes.body.session.id as string;

    // Prompt pointer contains only Project Alpha, never Secret Vault
    await sayAndSettle(
      server,
      scopedChat,
      `${tool("space_list")} ${tool("space_read", { spaceId: sSecret.space.id })} ${tool("space_search", { query: "Secret" })}`,
    );
    const payloads = stepPayloads(server, scopedChat);
    const sections = sectionsOf(payloads[0]!);
    expect(sections.get("spaces")).toContain("Project Alpha");
    expect(sections.get("spaces")).not.toContain("Secret Vault");

    const results = toolResults(server, scopedChat)
      .map((r) => r.text)
      .join("\n");
    expect(results).toContain("Project Alpha");
    expect(results).not.toContain("Secret Vault");
    expect(results).toContain(`Space ${sSecret.space.id} is not accessible or does not exist.`);

    // Scoped agent cannot create new Spaces or trash granted Spaces
    await sayAndSettle(
      server,
      scopedChat,
      `${tool("space_create", { title: "Unauthorized", components: [{ id: "root", component: "Text", text: "hi" }] })} ${tool("space_archive", { spaceId: sPublic.space.id, mode: "trash" })}`,
    );
    const refuseOut = toolResults(server, scopedChat)
      .map((r) => r.text)
      .join("\n");
    expect(refuseOut).toContain("Creating new Spaces is not permitted for scoped agents");
    expect(refuseOut).toContain("Moving granted Spaces to Trash is not permitted for scoped agents");

    // @Space mention validation & modelInput via POST /api/sessions/:id/messages
    const allowedText = `@${sPublic.space.title} check this`;
    const okMsg = await server.client.post(`/api/sessions/${scopedChat}/messages`, {
      requestId: crypto.randomUUID(),
      text: allowedText,
      mentions: [
        {
          kind: "space",
          id: sPublic.space.id,
          label: sPublic.space.title,
          start: 0,
          end: sPublic.space.title.length + 1,
        },
      ],
    });
    expect(okMsg.status).toBe(200);
    await settled(server, scopedChat, (await server.client.get(`/api/sessions/${scopedChat}`)).body.runs.length);
    const mentionPayload = stepPayloads(server, scopedChat).at(-1)!;
    expect(mentionPayload).toContain("read its latest revision with space_read before answering");

    const secretText = `@${sSecret.space.title} hello`;
    const badMentionRes = await server.client.post(`/api/sessions/${scopedChat}/messages`, {
      requestId: crypto.randomUUID(),
      text: secretText,
      mentions: [
        {
          kind: "space",
          id: sSecret.space.id,
          label: sSecret.space.title,
          start: 0,
          end: sSecret.space.title.length + 1,
        },
      ],
    });
    expect(badMentionRes.status).toBe(400);
    expect(badMentionRes.body.error.message).toBe("The mentioned Space is unavailable.");

    // Switching agent capability to off hides built-in skill and rejects @Space mentions
    await server.client.call("PATCH", `/api/agents/${scopedId}`, { body: { capabilities: { spaces: "off" } } });
    expect(server.host.plane.skills.list(scopedId).some((s) => s.id === SPACES_SKILL_ID)).toBe(false);
    const disabledMentionRes = await server.client.post(`/api/sessions/${scopedChat}/messages`, {
      requestId: crypto.randomUUID(),
      text: allowedText,
      mentions: [
        {
          kind: "space",
          id: sPublic.space.id,
          label: sPublic.space.title,
          start: 0,
          end: sPublic.space.title.length + 1,
        },
      ],
    });
    expect(disabledMentionRes.status).toBe(400);
    expect(disabledMentionRes.body.error.message).toBe("Spaces are disabled for this agent.");
  });
});
