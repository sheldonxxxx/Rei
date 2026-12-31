import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import type { Api } from "../../api/client.ts";
import { leaveSafely } from "../../lib/unsaved.tsx";
import { agent } from "../../test/fixtures.ts";
import { AgentSettingsDialog } from "./AgentSettingsDialog.tsx";

function setup(
  allowedConnectorIds: string[] | null = null,
  fail = false,
  wide = true,
  allowedKnowledgePageIds: string[] | null = null,
  knowledgePages: { id: string; parentId: string | null; title: string }[] = [
    { id: "pg_root", parentId: null, title: "Projects" },
    { id: "pg_child", parentId: "pg_root", title: "Rei" },
  ],
) {
  const updateAgent = vi.fn().mockResolvedValue({});
  const getConnectors = fail
    ? vi.fn().mockRejectedValue(new Error("offline"))
    : vi.fn().mockResolvedValue({
        connectors: [
          { id: "notes", name: "Notes", status: "connected" },
          { id: "calendar", name: "Calendar", status: "needs_auth" },
        ],
      });
  const knowledgeTree = vi.fn().mockResolvedValue({
    pages: knowledgePages.map((p) => ({
      ...p,
      description: "",
      activityAt: 1000,
      updatedAt: 1000,
      updatedBy: { kind: "user", id: null, name: "You" },
      locked: false,
      pinned: false,
      inbox: false,
      childCount: knowledgePages.filter((c) => c.parentId === p.id).length,
    })),
  });
  render(
    <AgentSettingsDialog
      agent={agent({ allowedConnectorIds, allowedKnowledgePageIds })}
      wide={wide}
      api={{ updateAgent, getConnectors, knowledgeTree } as unknown as Api}
      onClose={() => {}}
      onChangeLook={() => {}}
    />,
  );
  return updateAgent;
}

function goSection(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("saves only selected connectors, including unavailable ones", async () => {
  const update = setup();
  goSection("Connectors");
  fireEvent.change(screen.getByLabelText("Usable connectors"), { target: { value: "selected" } });
  fireEvent.click(await screen.findByRole("checkbox", { name: "Notes" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Calendar/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(expect.any(String), { allowedConnectorIds: ["notes", "calendar"] }),
  );
});

it("can disable all connectors", async () => {
  const update = setup();
  goSection("Connectors");
  fireEvent.change(screen.getByLabelText("Usable connectors"), { target: { value: "selected" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { allowedConnectorIds: [] }));
});

it("saves a changed sandbox network mode", async () => {
  const update = setup();
  goSection("Tools");
  fireEvent.change(screen.getByLabelText("Sandbox network"), { target: { value: "any" } });
  expect(screen.getByText(/Allows any site on ports 80 and 443/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { networkMode: "any" }));
});

it("opts in to managing triggers for other agents", async () => {
  const update = setup();
  goSection("Automation");
  const triggers = screen.getByLabelText("Triggers") as HTMLSelectElement;
  expect(triggers.value).toBe("own");
  fireEvent.change(triggers, { target: { value: "all" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { capabilities: { triggers: "all" } }));
});

it("hides Sandbox network when Sandbox is switched off and preserves edits across sections", async () => {
  const update = setup();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Researcher" } });
  goSection("Tools");
  expect(screen.getByLabelText("Sandbox network")).toBeTruthy();
  const sandbox = screen.getByRole("switch", { name: "Sandbox" });
  expect(sandbox.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(sandbox);
  expect(sandbox.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByLabelText("Sandbox network")).toBeNull();
  goSection("Context & data");
  fireEvent.change(screen.getByLabelText("Knowledge"), { target: { value: "read" } });
  fireEvent.change(screen.getByLabelText("Chat history"), { target: { value: "own" } });
  goSection("Automation");
  fireEvent.change(screen.getByLabelText("Worker delegation"), { target: { value: "own" } });
  goSection("General");
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Researcher");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      name: "Researcher",
      capabilities: {
        sandbox: false,
        knowledge: "read",
        chatHistory: "own",
        delegation: "own",
      },
    }),
  );
});

it("renders the mobile sheet shell when wide is false and saves changes", async () => {
  const update = setup(null, false, false);
  expect(screen.getByRole("navigation", { name: "Agent settings sections" })).toBeTruthy();
  goSection("Context & data");
  fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "read" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { capabilities: { memory: "read" } }));
});

it("keeps mode='model' as a compact dialog without section nav", () => {
  render(
    <AgentSettingsDialog
      mode="model"
      agent={agent()}
      api={
        { getModels: vi.fn().mockResolvedValue({ default: "gpt-6.1-sol", models: ["gpt-6.1-sol"] }) } as unknown as Api
      }
      onClose={() => {}}
      onChangeLook={() => {}}
    />,
  );
  expect(screen.queryByRole("navigation", { name: "Agent settings sections" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Model settings" })).toBeTruthy();
});

it("shows a connection-scoped model by its provider name", async () => {
  const model = "671dbe61-644/deepseek-v4.1-flash";
  render(
    <AgentSettingsDialog
      mode="model"
      agent={agent({ model })}
      api={
        {
          getModels: vi.fn().mockResolvedValue({
            default: model,
            models: [model],
            labels: { [model]: "opencode/deepseek-v4.1-flash" },
          }),
        } as unknown as Api
      }
      onClose={() => {}}
      onChangeLook={() => {}}
    />,
  );
  const options = await screen.findAllByRole("option", { name: "opencode/deepseek-v4.1-flash" });
  // The value keeps the routing id; only the text is friendly.
  expect(options.map((option) => (option as HTMLOptionElement).value)).toEqual([model, model]);
  expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe(model);
});

it("restores all connectors and preserves an existing list on load failure", async () => {
  const update = setup(["notes", "removed"], true);
  goSection("Connectors");
  expect((await screen.findByRole("alert")).textContent).toContain("Could not load connectors");
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Usable connectors"), { target: { value: "all" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.any(String), { allowedConnectorIds: null }));
});

it("scopes Knowledge to selected folders, hides scope when Knowledge is off, and restores All Knowledge", async () => {
  const update = setup();
  goSection("Context & data");
  expect(screen.getByLabelText("Knowledge scope")).toBeTruthy();

  // Switch Knowledge to off -> scope control disappears.
  fireEvent.change(screen.getByLabelText("Knowledge"), { target: { value: "off" } });
  expect(screen.queryByLabelText("Knowledge scope")).toBeNull();

  // Switch Knowledge back to read -> scope control reappears, select folder tree.
  fireEvent.change(screen.getByLabelText("Knowledge"), { target: { value: "read" } });
  fireEvent.change(screen.getByLabelText("Knowledge scope"), { target: { value: "selected" } });
  const projectsCheckbox = await screen.findByRole("checkbox", { name: "Projects" });
  fireEvent.click(projectsCheckbox);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      allowedKnowledgePageIds: ["pg_root"],
      capabilities: { knowledge: "read" },
    }),
  );

  // Resetting an existing scoped agent back to All Knowledge sends null.
  const updateReset = setup(null, false, true, ["pg_root"]);
  goSection("Context & data");
  expect((screen.getAllByLabelText("Knowledge scope").at(-1) as HTMLSelectElement).value).toBe("selected");
  fireEvent.change(screen.getAllByLabelText("Knowledge scope").at(-1)!, { target: { value: "all" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
  await waitFor(() => expect(updateReset).toHaveBeenCalledWith(expect.any(String), { allowedKnowledgePageIds: null }));
});

it("scopes Spaces capability and allowedSpaceIds", async () => {
  const updateAgent = vi.fn().mockResolvedValue({});
  const listSpaces = vi.fn().mockResolvedValue({
    spaces: [
      { id: "spc_1", title: "Kyoto Trip" },
      { id: "spc_2", title: "Sprint Board" },
    ],
    trashedCount: 0,
  });
  render(
    <AgentSettingsDialog
      agent={agent({ allowedSpaceIds: null })}
      wide={true}
      api={
        {
          updateAgent,
          getConnectors: vi.fn().mockResolvedValue({ connectors: [] }),
          listSpaces,
        } as unknown as Api
      }
      onClose={() => {}}
      onChangeLook={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Context & data" }));
  fireEvent.change(screen.getByLabelText("Spaces"), { target: { value: "read" } });
  fireEvent.change(screen.getByLabelText("Spaces scope"), { target: { value: "selected" } });
  fireEvent.click(await screen.findByRole("checkbox", { name: "Kyoto Trip" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(updateAgent).toHaveBeenCalledWith(expect.any(String), {
      allowedSpaceIds: ["spc_1"],
      capabilities: { spaces: "read" },
    }),
  );
});

it("edits and saves the agent description", async () => {
  const update = setup();
  fireEvent.change(screen.getByLabelText("Description"), {
    target: { value: "  Specializes in calendar and inbox triage.  " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(expect.any(String), {
      description: "Specializes in calendar and inbox triage.",
    }),
  );
});

describe("closing with unsaved edits", () => {
  function open(mode: "agent" | "model" = "agent") {
    const onClose = vi.fn();
    const onChangeLook = vi.fn();
    render(
      <AgentSettingsDialog
        agent={agent()}
        mode={mode}
        wide
        api={{ getConnectors: vi.fn().mockResolvedValue({ connectors: [] }) } as unknown as Api}
        onClose={onClose}
        onChangeLook={onChangeLook}
      />,
    );
    return { onClose, onChangeLook };
  }
  const describe_ = () => fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Long text" } });
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  it("asks on Escape, the Close button and a clicked notification, and keeps the text", async () => {
    const { onClose } = open();
    describe_();
    for (const leave of [
      () => fireEvent.keyDown(screen.getByLabelText("Description"), { key: "Escape" }),
      () => press("Close settings"),
      () => act(() => leaveSafely(onClose)),
    ]) {
      leave();
      expect(await screen.findByText("Discard unsaved changes?")).toBeTruthy();
      press("Keep editing");
      expect(onClose).not.toHaveBeenCalled();
    }
    expect((screen.getByLabelText("Description") as HTMLTextAreaElement).value).toBe("Long text");
    press("Close settings");
    await screen.findByText("Discard unsaved changes?");
    press("Discard");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before the look picker takes its place", async () => {
    const { onChangeLook } = open();
    describe_();
    press("Change look…");
    expect(await screen.findByText("Discard unsaved changes?")).toBeTruthy();
    press("Keep editing");
    expect(screen.getByLabelText("Description")).toBeTruthy();
    press("Change look…");
    await screen.findByText("Discard unsaved changes?");
    press("Discard");
    await waitFor(() => expect(onChangeLook).toHaveBeenCalledTimes(1));
  });

  it("closes at once with nothing edited, and with Cancel", () => {
    const { onClose } = open();
    press("Close settings");
    expect(onClose).toHaveBeenCalledTimes(1);
    describe_();
    press("Cancel");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("leaves an Escape that closes an input method's list alone", () => {
    const { onClose } = open();
    fireEvent.keyDown(screen.getByLabelText("Description"), { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });
});
