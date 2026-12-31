import type { Agent, SpaceDetail, SpaceSummary } from "@rei/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import type { Api } from "../api/client.ts";
import { SPACES_TRASH_ROUTE, SpacesPage } from "./SpacesPage.tsx";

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

const summary = (id: string, title: string, over: Partial<SpaceSummary> = {}): SpaceSummary => ({
  id,
  title,
  description: "",
  tags: [],
  status: "active",
  pinned: false,
  pinScheduleJson: null,
  viewKind: "a2ui",
  canvasAllowCdn: false,
  canvasCdnHosts: [],
  revision: 1,
  lastViewedRevision: 1,
  hasUnreadChanges: false,
  taint: [],
  pairedAgentId: null,
  pairedSessionId: null,
  createdAt: 1000,
  updatedAt: 2000,
  trashedAt: null,
  ...over,
});

const detail = (s: SpaceSummary): SpaceDetail => ({
  space: s,
  catalogId: "rei/catalog/1",
  protocolVersion: "1.0",
  components: [{ id: "root", component: "Column", children: [] }],
  dataModel: {},
  fallback: s.title,
  revisions: [],
  feeds: [],
});

beforeEach(() => {
  window.history.replaceState(null, "", "/spaces");
});

describe("SpacesPage", () => {
  it("lists pinned Spaces first, filters by search/status, creates a Space, and toggles pin", async () => {
    const trip = summary("spc_1", "Kyoto Trip", { pinned: true, tags: ["travel"], hasUnreadChanges: true });
    const sprint = summary("spc_2", "Q2 Sprint", { description: "Roadmap items" });
    const listSpaces = vi.fn().mockResolvedValue({ spaces: [sprint, trip], trashedCount: 1 });
    const spaceTags = vi.fn().mockResolvedValue({ tags: ["travel"] });
    const createSpace = vi.fn().mockResolvedValue({ space: detail(summary("spc_3", "New Workspace")) });
    const updateSpace = vi.fn().mockResolvedValue({ space: detail({ ...sprint, pinned: true }) });

    render(
      <SpacesPage
        api={{ listSpaces, spaceTags, createSpace, updateSpace } as unknown as Api}
        spaceId={null}
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
        onBack={() => {}}
      />,
    );

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Kyoto Trip");
    expect(screen.getByLabelText("Unread changes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pin Q2 Sprint" }));
    await waitFor(() => expect(updateSpace).toHaveBeenCalledWith("spc_2", { pinned: true }));

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(await screen.findByLabelText("Filter status"), { target: { value: "archived" } });
    fireEvent.change(screen.getByLabelText("Search Spaces"), { target: { value: "Kyoto" } });
    await waitFor(() => expect(listSpaces).toHaveBeenCalledWith({ status: "archived", q: "Kyoto" }));

    fireEvent.click(screen.getByRole("button", { name: "Remove Status: Archived filter" }));
    await waitFor(() => expect(listSpaces).toHaveBeenCalledWith({ status: "active", q: "Kyoto" }));

    fireEvent.click(screen.getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Title"), { target: { value: "New Workspace" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create Space" }));
    await waitFor(() => expect(createSpace).toHaveBeenCalledWith({ title: "New Workspace" }));
    await waitFor(() => expect(window.location.pathname).toBe("/spaces/spc_3"));
  });

  it("renders Trash and supports Restore and Delete permanently", async () => {
    const old = summary("spc_old", "Old Plan", { trashedAt: 3000 });
    const spaceTrash = vi.fn().mockResolvedValue({ spaces: [old] });
    const restoreSpace = vi.fn().mockResolvedValue({ space: detail({ ...old, trashedAt: null }) });
    const purgeSpace = vi.fn().mockResolvedValue({ ok: true });

    render(
      <SpacesPage
        api={{ spaceTrash, restoreSpace, purgeSpace } as unknown as Api}
        spaceId={SPACES_TRASH_ROUTE}
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
        onBack={() => {}}
      />,
    );

    expect(await screen.findByText("Old Plan")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restoreSpace).toHaveBeenCalledWith("spc_old"));

    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    const confirm = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(purgeSpace).toHaveBeenCalledWith("spc_old"));
  });

  it("renders Canvas and Scheduled badges and supports creating a Space from a Canvas starter blueprint", async () => {
    const budget = summary("spc_c1", "Budget Calc", {
      viewKind: "canvas",
      pinned: true,
      pinScheduleJson: JSON.stringify({ days: [1, 2, 3, 4, 5] }),
    });
    const listSpaces = vi.fn().mockResolvedValue({ spaces: [budget], trashedCount: 0 });
    const spaceTags = vi.fn().mockResolvedValue({ tags: [] });
    const listSpaceBlueprints = vi.fn().mockResolvedValue({
      blueprints: [
        {
          id: "builtin:budget-calculator",
          source: "builtin",
          name: "Budget Calculator (Canvas)",
          description: "Interactive split & expense calculator",
          viewKind: "canvas",
          tags: ["finance"],
        },
      ],
    });
    const createSpace = vi.fn().mockResolvedValue({ space: detail(summary("spc_new", "Budget Calculator")) });

    render(
      <SpacesPage
        api={{ listSpaces, spaceTags, listSpaceBlueprints, createSpace } as unknown as Api}
        spaceId={null}
        rev={0}
        changedSpaceId={null}
        agents={[agent()]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
        onBack={() => {}}
      />,
    );

    expect(await screen.findByText("Canvas")).toBeTruthy();
    expect(screen.getByText("Scheduled")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog");
    const bpBtn = await within(dialog).findByRole("button", { name: /Budget Calculator \(Canvas\)/ });
    fireEvent.click(bpBtn);
    fireEvent.click(within(dialog).getByLabelText(/Allow curated CDN libraries/));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create Space" }));

    await waitFor(() =>
      expect(createSpace).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Budget Calculator",
          blueprintId: "builtin:budget-calculator",
          canvasAllowCdn: true,
        }),
      ),
    );
  });

  const page = (api: object, spaceId: string | null = null) => (
    <SpacesPage
      api={api as Api}
      spaceId={spaceId}
      rev={0}
      changedSpaceId={null}
      agents={[agent()]}
      defaultAgentId="a1"
      onUnauthorized={() => {}}
      onNavigateSession={() => {}}
      onBack={() => {}}
    />
  );

  it("searches once typing pauses, keeps the list meanwhile, and shows only the newest search's answer", async () => {
    const answers = new Map<string, (titles: string[]) => void>();
    const listSpaces = vi.fn(({ q }: { q?: string }) => {
      if (!q) return Promise.resolve({ spaces: [summary("spc_1", "Everything")], trashedCount: 0 });
      return new Promise((resolve) =>
        answers.set(q, (titles) => resolve({ spaces: titles.map((t) => summary(t, t)), trashedCount: 0 })),
      );
    });
    render(page({ listSpaces, spaceTags: async () => ({ tags: [] }) }));
    await screen.findByText("Everything");
    const type = (value: string) => fireEvent.change(screen.getByLabelText("Search Spaces"), { target: { value } });
    for (const value of ["k", "ky", "kyo"]) type(value);
    await waitFor(() => expect(answers.has("kyo")).toBe(true));
    expect(listSpaces).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Everything")).toBeTruthy();

    type("osaka");
    await waitFor(() => expect(answers.has("osaka")).toBe(true));
    await act(async () => answers.get("osaka")!(["Osaka weekend"]));
    await act(async () => answers.get("kyo")!(["Kyoto trip"]));
    expect(screen.getByText("Osaka weekend")).toBeTruthy();
    expect(screen.queryByText("Kyoto trip")).toBeNull();
  });

  it("never shows one Space under another's address", async () => {
    let answerFirst: (v: { space: SpaceDetail }) => void = () => {};
    const getSpace = vi.fn((id: string) =>
      id === "spc_1"
        ? new Promise((resolve) => {
            answerFirst = resolve;
          })
        : Promise.resolve({ space: detail(summary("spc_2", "Second Space")) }),
    );
    const { rerender } = render(page({ getSpace }, "spc_1"));
    rerender(page({ getSpace }, "spc_2"));
    await screen.findByText("Second Space");
    await act(async () => answerFirst({ space: detail(summary("spc_1", "First Space")) }));
    expect(screen.getByText("Second Space")).toBeTruthy();
    expect(screen.queryByText("First Space")).toBeNull();
  });
});
