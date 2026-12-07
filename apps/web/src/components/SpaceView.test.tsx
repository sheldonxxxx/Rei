import type { Agent, KnowledgePageDetail, SpaceDetail } from "@rei/protocol";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Api } from "../api/client.ts";
import { SpaceView } from "./SpaceView.tsx";

const agent = (id = "a1", name = "Rei"): Agent => ({
  id,
  name,
  avatar: "R",
  model: null,
  thinkingLevel: "off",
  networkMode: "block",
  defaultProfile: "standard",
  homeSessionId: `home_${id}`,
});

function sampleSpace(over: Partial<SpaceDetail["space"]> = {}): SpaceDetail {
  return {
    space: {
      id: "spc_1",
      title: "Project Tracker",
      description: "Live board",
      tags: ["ops"],
      status: "active",
      pinned: false,
      pinScheduleJson: null,
      viewKind: "a2ui",
      revision: 3,
      lastViewedRevision: 1,
      hasUnreadChanges: true,
      taint: ["external"],
      pairedAgentId: "a1",
      pairedSessionId: null,
      createdAt: 1000,
      updatedAt: 5000,
      trashedAt: null,
      ...over,
    },
    catalogId: "rei/catalog/1",
    protocolVersion: "1.0",
    components: [
      { id: "root", component: "Column", children: ["metric", "md", "chk", "btn", "board", "embed"] },
      { id: "metric", component: "Metric", label: "Open tasks", value: "2", delta: "+1", tone: "positive" },
      { id: "md", component: "Markdown", text: "**Status:** Active" },
      { id: "chk", component: "CheckBox", label: "Book hotel", value: { "@path": "/done" } },
      {
        id: "btn",
        component: "Button",
        child: "btn-lbl",
        action: {
          event: {
            name: "rei:mutate",
            context: { op: "set", path: "/note", value: "Updated directly" },
          },
        },
      },
      { id: "btn-lbl", component: "Text", text: "Quick update" },
      {
        id: "board",
        component: "Board",
        title: "Work",
        columns: [
          { id: "todo", title: "To do" },
          { id: "doing", title: "Doing" },
        ],
        items: { "@path": "/cards" },
      },
      { id: "embed", component: "PageEmbed", pageId: "pg_1", section: "Notes", maxLines: 5 },
    ],
    dataModel: {
      done: false,
      note: "",
      cards: [{ id: "c1", columnId: "todo", title: "Draft spec", subtitle: "Due soon", badge: "P1" }],
    },
    fallback: "Project Tracker",
    revisions: [
      {
        spaceId: "spc_1",
        revision: 3,
        actor: { kind: "agent", id: "a1", name: "Rei" },
        sessionId: "ses_9",
        sessionTitle: "Sprint planning",
        runId: "run_1",
        toolCallId: "tc_1",
        hadOutsideContent: true,
        summary: "Added hotel item",
        changedPaths: ["/done"],
        createdAt: 5000,
        dataModel: { done: false },
      },
      {
        spaceId: "spc_1",
        revision: 1,
        actor: { kind: "user", id: null, name: "You" },
        sessionId: null,
        sessionTitle: null,
        runId: null,
        toolCallId: null,
        hadOutsideContent: false,
        summary: "Initial",
        changedPaths: [],
        createdAt: 1000,
        dataModel: { done: false },
      },
    ],
    feeds: [],
  };
}

const knowledgeDetail: KnowledgePageDetail = {
  page: {
    id: "pg_1",
    parentId: null,
    title: "Architecture Notes",
    description: "",
    revision: 1,
    locked: false,
    pinned: false,
    inbox: false,
    external: false,
    metadata: { tags: [] },
    createdBy: { kind: "user", id: null, name: "You" },
    createdAt: 1000,
    updatedBy: { kind: "user", id: null, name: "You" },
    updatedAt: 1000,
    activityAt: 1000,
    trashedAt: null,
  },
  body: "# Overview\nSkip\n## Notes\nKeep this line",
  ancestors: [],
  children: [],
  backlinks: [],
  files: [],
  revisions: [],
};

describe("SpaceView", () => {
  it("renders catalog extensions, executes zero-LLM mutations without Sent badge, catches up, restores history, and edits agent access", async () => {
    const initial = sampleSpace();
    const stillUnread = sampleSpace({ revision: 4, hasUnreadChanges: true, lastViewedRevision: 1 });
    const caughtUp = sampleSpace({ revision: 4, hasUnreadChanges: false, lastViewedRevision: 4 });
    const getSpace = vi.fn().mockResolvedValue({ space: initial });
    const mutateSpace = vi.fn().mockResolvedValue({ space: stillUnread });
    const markSpaceViewed = vi.fn().mockResolvedValue({ space: caughtUp });
    const restoreSpaceRevision = vi.fn().mockResolvedValue({ space: caughtUp });
    const getSpaceAccess = vi.fn().mockResolvedValue({
      agents: [
        {
          agentId: "a1",
          agentName: "Rei",
          agentAvatar: "R",
          capability: "read_write",
          scopeMode: "selected",
          hasAccess: true,
        },
        { agentId: "a2", agentName: "Helper", agentAvatar: "H", capability: "off", scopeMode: "all", hasAccess: false },
      ],
    });
    const updateSpaceAccess = vi.fn().mockResolvedValue({
      agents: [
        {
          agentId: "a1",
          agentName: "Rei",
          agentAvatar: "R",
          capability: "read_write",
          scopeMode: "selected",
          hasAccess: false,
        },
        { agentId: "a2", agentName: "Helper", agentAvatar: "H", capability: "off", scopeMode: "all", hasAccess: false },
      ],
    });
    const getKnowledgePage = vi.fn().mockResolvedValue(knowledgeDetail);

    render(
      <SpaceView
        api={
          {
            getSpace,
            mutateSpace,
            markSpaceViewed,
            restoreSpaceRevision,
            getSpaceAccess,
            updateSpaceAccess,
            getKnowledgePage,
          } as unknown as Api
        }
        spaceId="spc_1"
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
      />,
    );

    expect(await screen.findByText("Project Tracker")).toBeTruthy();
    expect(screen.getByText("Outside content")).toBeTruthy();
    expect(screen.getByText("Open tasks")).toBeTruthy();
    expect(screen.getByText("Draft spec")).toBeTruthy();
    expect(await screen.findByText("Keep this line")).toBeTruthy();

    // Direct checkbox mutation
    fireEvent.click(screen.getByRole("checkbox", { name: "Book hotel" }));
    await waitFor(() =>
      expect(mutateSpace).toHaveBeenCalledWith(
        "spc_1",
        expect.objectContaining({ baseRevision: 3, op: "set", path: "/done", value: true }),
      ),
    );

    // Direct rei:mutate button does not display "Sent"
    fireEvent.click(screen.getByRole("button", { name: "Quick update" }));
    await waitFor(() =>
      expect(mutateSpace).toHaveBeenCalledWith(
        "spc_1",
        expect.objectContaining({ op: "set", path: "/note", value: "Updated directly" }),
      ),
    );
    expect(screen.queryByText("Sent")).toBeNull();

    // Board column move mutates item columnId
    fireEvent.change(screen.getByLabelText("Move Draft spec to column"), { target: { value: "doing" } });
    await waitFor(() =>
      expect(mutateSpace).toHaveBeenCalledWith(
        "spc_1",
        expect.objectContaining({ op: "set", path: "/cards/0/columnId", value: "doing" }),
      ),
    );

    // Catch-up pill
    fireEvent.click(screen.getByRole("button", { name: "Mark caught up" }));
    await waitFor(() => expect(markSpaceViewed).toHaveBeenCalledWith("spc_1"));

    // Agent Access popover
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    const reiCheck = await screen.findByRole("checkbox", { name: "Allow Rei" });
    expect((screen.getByRole("checkbox", { name: "Allow Helper" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(reiCheck);
    await waitFor(() =>
      expect(updateSpaceAccess).toHaveBeenCalledWith("spc_1", { updates: [{ agentId: "a1", allow: false }] }),
    );

    // History drawer + restore (click r1's Restore button, which is last)
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("link", { name: "Trace" }).getAttribute("href")).toBe("/s/ses_9");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Restore" }).at(-1)!);
    await waitFor(() => expect(restoreSpaceRevision).toHaveBeenCalledWith("spc_1", 1));
  });
});
