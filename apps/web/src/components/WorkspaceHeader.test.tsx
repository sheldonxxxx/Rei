import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/primitives/button.tsx";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { BackButton } from "./BackButton.tsx";
import { WorkspaceHeader } from "./WorkspaceHeader.tsx";

describe("WorkspaceHeader", () => {
  it("renders back button, string title as h1, meta, toolbar, actions, and chips", () => {
    const onBack = vi.fn();
    render(
      <WorkspaceHeader
        back={<BackButton label="Back to Spaces" onClick={onBack} />}
        title="Spaces"
        meta={<span>r3</span>}
        toolbar={<input aria-label="Search" />}
        actions={<Button size="sm">New Space</Button>}
        chips={<div>Status: Archived</div>}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Spaces" })).toBeTruthy();
    expect(screen.getByText("r3")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Search" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New Space" })).toBeTruthy();
    expect(screen.getByText("Status: Archived")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to Spaces" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("renders custom node titles directly without wrapping in h1", () => {
    render(<WorkspaceHeader title={<h2>Chat title</h2>} />);
    expect(screen.getByRole("heading", { level: 2, name: "Chat title" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });
});
