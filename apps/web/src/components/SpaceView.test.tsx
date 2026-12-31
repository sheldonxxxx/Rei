import type { Agent, KnowledgePageDetail, SpaceDetail } from "@rei/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import type { Api } from "../api/client.ts";
import { ApiError } from "../api/client.ts";
import { openMenu } from "../test/menu.ts";
import { SpaceView } from "./SpaceView.tsx";

const agent = (id = "a1", name = "Rei"): Agent => ({
  id,
  name,
  avatar: "R",
  model: "gpt-6.1-sol",
  homeModel: null,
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
      canvasAllowCdn: false,
      canvasCdnHosts: [],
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

afterEach(() => {
  vi.unstubAllGlobals();
});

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
    const getConnectors = vi.fn().mockResolvedValue({ connectors: [] });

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
            getConnectors,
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

    // Header no longer renders standalone Agents, Feeds, History, or Chat buttons.
    expect(screen.queryByRole("button", { name: "Agents" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Feeds" })).toBeNull();
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Chat ·/ })).toBeNull();

    // Floating assistant renders cleanly in the Space view.
    expect(screen.getByRole("complementary", { name: "Rei, the assistant" })).toBeTruthy();

    // Agent access modal from three-dots menu
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Agent access" }));
    const accessDialog = await screen.findByRole("dialog", { name: "Agent access" });
    const reiCheck = await within(accessDialog).findByRole("checkbox", { name: "Allow Rei" });
    expect((within(accessDialog).getByRole("checkbox", { name: "Allow Helper" }) as HTMLInputElement).disabled).toBe(
      true,
    );
    fireEvent.click(reiCheck);
    await waitFor(() =>
      expect(updateSpaceAccess).toHaveBeenCalledWith("spc_1", { updates: [{ agentId: "a1", allow: false }] }),
    );
    fireEvent.click(within(accessDialog).getByRole("button", { name: "Done" }));

    // Feeds modal from three-dots menu
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Feeds/ }));
    const feedsDialog = await screen.findByRole("dialog", { name: "Space Feeds" });
    expect(within(feedsDialog).getByText("No feeds attached yet.")).toBeTruthy();
    fireEvent.click(within(feedsDialog).getByRole("button", { name: "Done" }));

    // Revision history modal + restore (click r1's Restore button, which is last)
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Revision history" }));
    const historyDialog = await screen.findByRole("dialog", { name: "Revision history" });
    expect(within(historyDialog).getByRole("link", { name: "Trace" }).getAttribute("href")).toBe("/s/ses_9");
    fireEvent.click(within(historyDialog).getAllByRole("button", { name: "Restore" }).at(-1)!);
    await waitFor(() => expect(restoreSpaceRevision).toHaveBeenCalledWith("spc_1", 1));
  });

  it("lazily creates the paired session when sending via FloatingAssistant", async () => {
    class StubEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 1;
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
    vi.stubGlobal("EventSource", StubEventSource);
    try {
      const getSpace = vi.fn().mockResolvedValue({ space: sampleSpace() });
      const getKnowledgePage = vi.fn().mockResolvedValue(knowledgeDetail);
      const ensureSpacePairedSession = vi.fn().mockResolvedValue({ sessionId: "ses_paired", agentId: "a1" });
      const sendMessage = vi.fn().mockResolvedValue({ messageId: "msg_1" });

      render(
        <SpaceView
          api={{ getSpace, getKnowledgePage, ensureSpacePairedSession, sendMessage } as unknown as Api}
          spaceId="spc_1"
          rev={0}
          changedSpaceId={null}
          agents={[agent()]}
          defaultAgentId="a1"
          onUnauthorized={() => {}}
          onNavigateSession={() => {}}
        />,
      );

      const input = (await screen.findByLabelText("Message Rei")) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "Summarize blockers" } });
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(ensureSpacePairedSession).toHaveBeenCalledWith("spc_1", { agentId: "a1" }));
      await waitFor(() =>
        expect(sendMessage).toHaveBeenCalledWith("ses_paired", expect.any(String), "Summarize blockers"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders Canvas mode controls: opt-in CDN banner, source inspector, export links, pin schedule, and agent worker feeds", async () => {
    const canvasDetail: SpaceDetail = {
      ...sampleSpace({
        viewKind: "canvas",
        canvasAllowCdn: false,
        canvasCdnHosts: ["cdn.jsdelivr.net"],
        pinned: true,
        pinScheduleJson: JSON.stringify({ days: [1, 3], startTime: "09:00", endTime: "18:00" }),
      }),
      components: [],
      canvasHtml: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><div id="chart">Chart</div>',
    };
    const enabledDetail: SpaceDetail = {
      ...canvasDetail,
      space: { ...canvasDetail.space, canvasAllowCdn: true },
    };
    const getSpace = vi.fn().mockResolvedValue({ space: canvasDetail });
    const getConnectors = vi.fn().mockResolvedValue({ connectors: [] });
    const updateSpace = vi.fn().mockResolvedValue({ space: enabledDetail });
    const createSpaceFeed = vi.fn().mockResolvedValue({
      feed: {
        id: "sfd_1",
        spaceId: "spc_1",
        targetPath: "/",
        sourceKind: "worker_session",
        config: { prompt: "Refresh chart metrics" },
        intervalSec: 900,
        status: "idle",
        lastSyncedAt: null,
        lastError: null,
        createdAt: 1,
        updatedAt: 1,
      },
    });
    const spaceExportUrl = vi.fn((id: string, fmt: "md" | "html") => `/api/spaces/${id}/export?format=${fmt}`);

    render(
      <SpaceView
        api={{ getSpace, getConnectors, updateSpace, createSpaceFeed, spaceExportUrl } as unknown as Api}
        spaceId="spc_1"
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
      />,
    );

    const iframe = (await screen.findByTitle("Project Tracker")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.getByText(/cdn\.jsdelivr\.net/)).toBeTruthy();

    // Allow CDN banner
    fireEvent.click(screen.getByRole("button", { name: "Allow CDN libraries" }));
    await waitFor(() => expect(updateSpace).toHaveBeenCalledWith("spc_1", { canvasAllowCdn: true }));

    // Inspect source & export links in Space options dropdown
    openMenu(screen.getByRole("button", { name: "Space options" }));
    const exportMd = await screen.findByRole("menuitem", { name: "Export Markdown" });
    expect(exportMd.getAttribute("href")).toBe("/api/spaces/spc_1/export?format=md");
    fireEvent.click(screen.getByRole("menuitem", { name: "Inspect source" }));
    const sourceDialog = await screen.findByRole("dialog", { name: "Canvas source" });
    expect(sourceDialog.textContent).toContain("cdn.jsdelivr.net/npm/chart.js");
    fireEvent.click(within(sourceDialog).getAllByRole("button", { name: "Close" })[0]!);

    // Details & tags: toggle Friday pin day + save pinScheduleJson
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details & tags" }));
    const detailsDialog = await screen.findByRole("dialog", { name: "Space details" });
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "Fri" }));
    fireEvent.click(within(detailsDialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateSpace).toHaveBeenLastCalledWith(
        "spc_1",
        expect.objectContaining({
          pinned: true,
          pinScheduleJson: JSON.stringify({ days: [1, 3, 5], startTime: "09:00", endTime: "18:00" }),
          canvasAllowCdn: true,
        }),
      ),
    );

    // Feeds modal: switch to Agent worker and create feed
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Feeds/ }));
    const feedsDialog = await screen.findByRole("dialog", { name: "Space Feeds" });
    fireEvent.click(within(feedsDialog).getByRole("button", { name: "Agent worker" }));
    fireEvent.change(within(feedsDialog).getByLabelText("Worker prompt"), {
      target: { value: "Refresh chart metrics" },
    });
    fireEvent.click(within(feedsDialog).getByRole("button", { name: "Add agent worker feed" }));
    await waitFor(() =>
      expect(createSpaceFeed).toHaveBeenCalledWith("spc_1", {
        targetPath: "/",
        sourceKind: "worker_session",
        config: { prompt: "Refresh chart metrics" },
        intervalSec: 900,
      }),
    );
  });

  it("renders dynamic data-bound Metric.tone and repeating List template children with relative @path bindings", async () => {
    const base = sampleSpace();
    base.components = [
      { id: "root", component: "Column", children: ["hotel-kpi", "task-list"] },
      {
        id: "hotel-kpi",
        component: "Metric",
        label: "Hotel status",
        value: { "@path": "/hotelStatus" },
        tone: { "@path": "/hotelTone" },
      },
      { id: "task-list", component: "List", children: { componentId: "task-row", path: "/tasks" } },
      { id: "task-row", component: "Row", children: ["task-chk", "task-badge"] },
      { id: "task-chk", component: "CheckBox", label: { "@path": "title" }, value: { "@path": "done" } },
      {
        id: "task-badge",
        component: "Metric",
        label: "Priority",
        value: { "@path": "priority" },
        tone: { "@path": "tone" },
      },
    ];
    base.dataModel = {
      hotelStatus: "Pending",
      hotelTone: "negative",
      tasks: [
        { title: "Reserve Shinkansen", done: true, priority: "High", tone: "positive" },
        { title: "Confirm Ryokan", done: false, priority: "Urgent", tone: "negative" },
      ],
    };
    const getSpace = vi.fn(async () => ({ space: base }));
    const getConnectors = vi.fn(async () => []);
    const updateSpace = vi.fn(async () => ({ space: base }));
    render(
      <SpaceView
        api={{ getSpace, getConnectors, updateSpace } as unknown as Api}
        spaceId="spc_1"
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
      />,
    );

    const kpiValue = await screen.findByText("Pending");
    expect(kpiValue.closest(".srf-metric")?.getAttribute("data-tone")).toBe("negative");

    expect(screen.getByText("Reserve Shinkansen")).toBeTruthy();
    expect(screen.getByText("Confirm Ryokan")).toBeTruthy();
    expect(screen.getByText("High").closest(".srf-metric")?.getAttribute("data-tone")).toBe("positive");
    expect(screen.getByText("Urgent").closest(".srf-metric")?.getAttribute("data-tone")).toBe("negative");
  });

  it("renders Library file: images in Image, Gallery, Links, and Markdown, and opens FilePreview on file link click", async () => {
    const base = sampleSpace();
    base.components = [
      { id: "root", component: "Column", children: ["hero-img", "photo-gallery", "ref-links", "doc-md"] },
      { id: "hero-img", component: "Image", url: "file:file_hero", description: "Hero photo" },
      {
        id: "photo-gallery",
        component: "Gallery",
        title: "Gallery",
        images: [{ url: "file:file_gal@ver_7", caption: "Pinned view", link: "file:file_gal@ver_7" }],
      },
      {
        id: "ref-links",
        component: "Links",
        title: "Attachments",
        links: [{ url: "file:file_spec", title: "Project Spec PDF", image: "file:file_thumb" }],
      },
      { id: "doc-md", component: "Markdown", text: "![Diagram](file:file_diag)\n\nSee [Architecture](file:file_doc)." },
    ];
    base.dataModel = {};
    const getSpace = vi.fn(async () => ({ space: base }));
    const getConnectors = vi.fn(async () => []);
    const updateSpace = vi.fn(async () => ({ space: base }));
    const getFile = vi.fn(async (id: string) => ({
      file: {
        id,
        name: "Project Spec.pdf",
        origin: "upload" as const,
        creator: "You",
        createdAt: 1000,
        updatedAt: 2000,
        folderId: null,
        favorite: false,
        trashedAt: null,
        current: {
          fileId: id,
          versionId: "ver_cur",
          attachmentId: "att_1",
          number: 1,
          name: "Project Spec.pdf",
          mediaType: "application/pdf",
          size: 1024,
          creator: "You",
          createdAt: 1000,
        },
      },
      folder: null,
      versions: [
        {
          fileId: id,
          versionId: "ver_cur",
          attachmentId: "att_1",
          number: 1,
          name: "Project Spec.pdf",
          mediaType: "application/pdf",
          size: 1024,
          creator: "You",
          createdAt: 1000,
        },
      ],
      chats: [],
    }));
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));

    try {
      render(
        <SpaceView
          api={{ getSpace, getConnectors, updateSpace, getFile } as unknown as Api}
          spaceId="spc_1"
          rev={0}
          changedSpaceId={null}
          agents={[agent()]}
          defaultAgentId="a1"
          onUnauthorized={() => {}}
          onNavigateSession={() => {}}
        />,
      );

      const heroImg = (await screen.findByAltText("Hero photo")) as HTMLImageElement;
      expect(heroImg.getAttribute("src")).toBe("/api/files/file_hero/content?thumbnail=1");

      const galImg = screen.getByAltText("Pinned view") as HTMLImageElement;
      expect(galImg.getAttribute("src")).toBe("/api/files/file_gal/versions/ver_7/content?thumbnail=1");

      const diagImg = screen.getByAltText("Diagram") as HTMLImageElement;
      expect(diagImg.getAttribute("src")).toBe("/api/files/file_diag/content?thumbnail=1");

      fireEvent.click(screen.getByRole("button", { name: "Project Spec PDF" }));
      await waitFor(() => expect(getFile).toHaveBeenCalledWith("file_spec"));
      await screen.findByRole("dialog");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  const view = (api: object, over: Partial<Parameters<typeof SpaceView>[0]> = {}) => (
    <SpaceView
      api={api as Api}
      spaceId="spc_1"
      rev={0}
      changedSpaceId={null}
      agents={[agent(), agent("a2", "Helper")]}
      defaultAgentId="a1"
      onUnauthorized={() => {}}
      onNavigateSession={() => {}}
      {...over}
    />
  );
  const twoTicks = (dataModel: SpaceDetail["dataModel"], over: Partial<SpaceDetail["space"]> = {}): SpaceDetail => ({
    ...sampleSpace(over),
    components: [
      { id: "root", component: "Column", children: ["a", "b"] },
      { id: "a", component: "CheckBox", label: "Tickets", value: { "@path": "/a" } },
      { id: "b", component: "CheckBox", label: "Hotel", value: { "@path": "/b" } },
    ],
    dataModel,
  });

  it("saves two quick ticks, one after the other", async () => {
    let now = twoTicks({ a: false, b: false });
    const send: (() => void)[] = [];
    const mutateSpace = vi.fn(async (_id: string, req: { baseRevision: number; path: string; value: unknown }) => {
      await new Promise<void>((resolve) => send.push(resolve));
      if (req.baseRevision !== now.space.revision) throw new ApiError(409, "stale_revision", "stale");
      const revision = now.space.revision + 1;
      now = twoTicks({ ...now.dataModel, [req.path.slice(1)]: req.value }, { revision, updatedAt: 5000 + revision });
      return { space: now };
    });
    render(view({ getSpace: async () => ({ space: now }), mutateSpace }));
    const box = (name: string) => screen.getByRole("checkbox", { name });
    await screen.findByRole("checkbox", { name: "Tickets" });
    fireEvent.click(box("Tickets"));
    fireEvent.click(box("Hotel"));
    await waitFor(() => expect(send).toHaveLength(1));
    await act(async () => send[0]!());
    await waitFor(() => expect(send).toHaveLength(2));
    expect(box("Hotel").getAttribute("aria-checked")).toBe("true");
    await act(async () => send[1]!());
    expect(now.dataModel).toEqual({ a: true, b: true });
    expect([box("Tickets"), box("Hotel")].map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the newer of two answers that arrive out of order", async () => {
    const answers: ((space: SpaceDetail) => void)[] = [];
    const getSpace = () =>
      new Promise((resolve) => {
        answers.push((space) => resolve({ space }));
      });
    const { rerender } = render(view({ getSpace }));
    const api = { getSpace };
    rerender(view(api, { rev: 1 }));
    rerender(view(api, { rev: 2 }));
    await waitFor(() => expect(answers.length).toBeGreaterThan(1));
    await act(async () => answers.at(-1)!(sampleSpace({ title: "Newest", revision: 9 })));
    await act(async () => answers[0]!(sampleSpace({ title: "Older", revision: 4 })));
    expect(screen.getByText("Newest")).toBeTruthy();
  });

  it("leaves an embedded Knowledge page alone while the Space is only drawn again, and never blanks it", async () => {
    let answer: (page: KnowledgePageDetail) => void = () => {};
    const getKnowledgePage = vi
      .fn()
      .mockResolvedValueOnce(knowledgeDetail)
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const getSpace = vi.fn().mockResolvedValue({ space: sampleSpace() });
    const api = { getSpace, getKnowledgePage };
    const { rerender } = render(view(api));
    await screen.findByText("Keep this line");
    rerender(view(api, { agents: [agent()] }));
    openMenu(screen.getByRole("button", { name: "Space options" }));
    expect(getKnowledgePage).toHaveBeenCalledTimes(1);

    getSpace.mockResolvedValue({ space: sampleSpace({ revision: 4 }) });
    rerender(view(api, { rev: 1 }));
    await waitFor(() => expect(getKnowledgePage).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Keep this line")).toBeTruthy();
    expect(screen.queryByText("Loading page…")).toBeNull();
    await act(async () => answer({ ...knowledgeDetail, body: "## Notes\nNew line" }));
    expect(screen.getByText("New line")).toBeTruthy();
  });

  it("leaves the old agent's chat when another agent is paired", async () => {
    const paired = sampleSpace({ pairedAgentId: "a1", pairedSessionId: "ses_old" });
    const updateSpace = vi.fn().mockResolvedValue({
      space: sampleSpace({ pairedAgentId: "a2", pairedSessionId: null, updatedAt: 6000 }),
    });
    const ensureSpacePairedSession = vi.fn().mockResolvedValue({ sessionId: "ses_new", agentId: "a2" });
    const sendMessage = vi.fn().mockResolvedValue({ messageId: "msg_1" });
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
    const api = {
      getSpace: async () => ({ space: paired }),
      getKnowledgePage: async () => knowledgeDetail,
      updateSpace,
      ensureSpacePairedSession,
      sendMessage,
    };
    render(view(api));
    await screen.findByText("Project Tracker");
    openMenu(screen.getByRole("button", { name: "Space options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Details & tags" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Paired agent"), { target: { value: "a2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.change(await screen.findByLabelText("Message Helper"), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(ensureSpacePairedSession).toHaveBeenCalledWith("spc_1", { agentId: "a2" }));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith("ses_new", expect.any(String), "Hello"));
  });

  it("says inside the dialog when a feed, a revision or the access list does not work", async () => {
    const no = (text: string) => vi.fn().mockRejectedValue(new ApiError(502, "bad_gateway", text));
    const feed = {
      id: "feed_1",
      spaceId: "spc_1",
      targetPath: "/feed",
      sourceKind: "connector_tool" as const,
      config: { tool: "list" },
      intervalSec: 900,
      status: "idle" as const,
      lastSyncedAt: null,
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const refreshSpaceFeed = no("The connector did not answer.");
    const api = {
      getSpace: async () => ({ space: { ...sampleSpace(), feeds: [feed] } }),
      getKnowledgePage: async () => knowledgeDetail,
      getConnectors: async () => ({ connectors: [] }),
      refreshSpaceFeed,
      deleteSpaceFeed: no("The feed was not removed."),
      restoreSpaceRevision: no("That revision could not be restored."),
      getSpaceAccess: no("The access list did not load."),
    };
    render(view(api));
    await screen.findByText("Project Tracker");
    const open = async (item: RegExp) => {
      openMenu(screen.getByRole("button", { name: "Space options" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
      return within(await screen.findByRole("dialog"));
    };
    const close = async () => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    let dialog = await open(/Feeds/);
    fireEvent.click(dialog.getByRole("button", { name: "Refresh" }));
    expect(await dialog.findByText("The connector did not answer.")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
    expect(await dialog.findByText("The feed was not removed.")).toBeTruthy();
    await close();
    dialog = await open(/Revision history/);
    fireEvent.click(dialog.getByRole("button", { name: "Restore" }));
    expect(await dialog.findByText("That revision could not be restored.")).toBeTruthy();
    await close();
    dialog = await open(/Agent access/);
    expect(await dialog.findByText("The access list did not load.")).toBeTruthy();
  });
});
