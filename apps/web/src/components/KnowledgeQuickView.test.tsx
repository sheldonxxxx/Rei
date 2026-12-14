import type { KnowledgePageDetail } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { type Api, ApiError } from "../api/client.ts";
import { scrollSectionIntoView } from "../lib/sectionScroll.ts";
import { KnowledgeQuickView } from "./KnowledgeQuickView.tsx";

vi.mock("../lib/sectionScroll.ts", () => ({ scrollSectionIntoView: vi.fn() }));

const actor = { kind: "agent" as const, id: "a1", name: "Rei" };

function makeDetail(
  id: string,
  title: string,
  body: string,
  extra: Partial<KnowledgePageDetail["page"]> = {},
): KnowledgePageDetail {
  return {
    page: {
      metadata: { tags: ["travel", "kyoto"] },
      id,
      parentId: null,
      title,
      description: "Notes for the trip",
      revision: 1,
      locked: false,
      pinned: false,
      inbox: false,
      external: false,
      createdBy: actor,
      createdAt: 1000,
      updatedBy: actor,
      updatedAt: 2000,
      activityAt: 2000,
      trashedAt: null,
      ...extra,
    },
    body,
    ancestors: [],
    children: [],
    backlinks: [],
    files: [],
    revisions: [],
  };
}

describe("KnowledgeQuickView", () => {
  it("shows loading, then minimal controls and page content, and navigates internal page links in quick view", async () => {
    const p1 = makeDetail("p1", "Kyoto Guide", "## Packing\n\nBring shoes.\n\nSee [Food](page:p2#ramen).");
    const getKnowledgePage = vi.fn().mockResolvedValue(p1);
    const onOpenPage = vi.fn();
    const onClose = vi.fn();

    render(
      <KnowledgeQuickView
        id="qv-1"
        api={{ getKnowledgePage } as unknown as Api}
        target={{ nonce: 1, pageId: "p1", anchor: "packing" }}
        onOpenPage={onOpenPage}
        onClose={onClose}
      />,
    );

    expect(screen.getByRole("status").textContent).toBe("Loading…");
    const openLink = screen.getByRole("link", { name: "Open in Knowledge" });
    expect(openLink.getAttribute("href")).toBe("/knowledge/p1#packing");

    const closeBtn = screen.getByRole("button", { name: "Close quick view" });
    expect(document.activeElement).toBe(closeBtn);

    expect(await screen.findByText("Kyoto Guide")).toBeTruthy();
    expect(screen.getByText("Notes for the trip")).toBeTruthy();
    expect(screen.getByText("travel")).toBeTruthy();
    expect(screen.getByText("Bring shoes.")).toBeTruthy();

    // Minimal controls: no editor, pin, lock, history, move, or trash controls.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Lock for agents" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More page actions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy section link" })).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Food" }));
    expect(onOpenPage).toHaveBeenCalledWith("p2", "ramen");

    fireEvent.keyDown(screen.getByRole("complementary", { name: "Knowledge" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("scrolls to matching section anchors in the preview only", async () => {
    const scroll = vi.mocked(scrollSectionIntoView);
    scroll.mockClear();
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      const p1 = makeDetail("p1", "Plan", "## Day One\n\nWalk\n\n## Day Two\n\nTrain");
      const getKnowledgePage = vi.fn().mockResolvedValue(p1);
      const { container, rerender } = render(
        <KnowledgeQuickView
          id="qv-2"
          api={{ getKnowledgePage } as unknown as Api}
          target={{ nonce: 1, pageId: "p1", anchor: "day-two" }}
          onOpenPage={() => {}}
          onClose={() => {}}
        />,
      );
      const body = container.querySelector(".knowledge-panel-body") as HTMLElement;
      await waitFor(() => expect(scroll).toHaveBeenCalledWith(body, document.getElementById("section-day-two")));

      rerender(
        <KnowledgeQuickView
          id="qv-2"
          api={{ getKnowledgePage } as unknown as Api}
          target={{ nonce: 2, pageId: "p1", anchor: "day-one" }}
          onOpenPage={() => {}}
          onClose={() => {}}
        />,
      );
      await waitFor(() => expect(scroll).toHaveBeenLastCalledWith(body, document.getElementById("section-day-one")));
      // The section's pane scrolls, never an ancestor of it.
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it("shows missing state on 404, error state on failure, and refreshes when rev changes", async () => {
    const getKnowledgePage = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(404, "not_found", "Gone"))
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce(makeDetail("p1", "Recovered", "Fresh text"));

    const { rerender } = render(
      <KnowledgeQuickView
        id="qv-3"
        api={{ getKnowledgePage } as unknown as Api}
        target={{ nonce: 1, pageId: "p1", anchor: null }}
        rev={1}
        onOpenPage={() => {}}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByText(/doesn't exist any more/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Knowledge" }).getAttribute("href")).toBe("/knowledge");

    rerender(
      <KnowledgeQuickView
        id="qv-3"
        api={{ getKnowledgePage } as unknown as Api}
        target={{ nonce: 1, pageId: "p1", anchor: null }}
        rev={2}
        onOpenPage={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();

    rerender(
      <KnowledgeQuickView
        id="qv-3"
        api={{ getKnowledgePage } as unknown as Api}
        target={{ nonce: 1, pageId: "p1", anchor: null }}
        rev={3}
        onOpenPage={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText("Fresh text")).toBeTruthy();
  });

  it("marks closing state inert and calls onCloseEnd after transitionend or timeout", async () => {
    const getKnowledgePage = vi.fn().mockResolvedValue(makeDetail("p1", "Plan", "Body"));
    const onCloseEnd = vi.fn();
    const { container, rerender } = render(
      <KnowledgeQuickView
        id="qv-4"
        api={{ getKnowledgePage } as unknown as Api}
        target={{ nonce: 1, pageId: "p1", anchor: null }}
        onOpenPage={() => {}}
        onClose={() => {}}
        onCloseEnd={onCloseEnd}
      />,
    );
    await screen.findByText("Plan");

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      rerender(
        <KnowledgeQuickView
          id="qv-4"
          api={{ getKnowledgePage } as unknown as Api}
          target={{ nonce: 1, pageId: "p1", anchor: null }}
          closing
          onOpenPage={() => {}}
          onClose={() => {}}
          onCloseEnd={onCloseEnd}
        />,
      );

      const aside = container.querySelector("aside.knowledge-panel") as HTMLElement;
      expect(aside.getAttribute("data-closing")).toBe("true");
      expect(aside.getAttribute("aria-hidden")).toBe("true");
      expect(aside.hasAttribute("inert")).toBe(true);
      expect(screen.queryByRole("complementary")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(onCloseEnd).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
