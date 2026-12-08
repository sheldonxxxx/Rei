import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/primitives/button.tsx";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { Tip } from "./Tip.tsx";

describe("Tip", () => {
  it("opens on hover with label and optional shortcut", async () => {
    const user = userEvent.setup();
    render(
      <Tip label="Refresh" shortcut="R">
        <Button type="button" aria-label="Refresh">
          Refresh
        </Button>
      </Tip>,
    );

    await user.hover(screen.getByRole("button", { name: "Refresh" }));
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toBe("RefreshR");
  });

  it("opens on keyboard focus and suppresses non-focus-visible programmatic focus", async () => {
    render(
      <Tip label="Search">
        <Button type="button">Search</Button>
      </Tip>,
    );

    const button = screen.getByRole("button", { name: "Search" });
    const origMatches = button.matches.bind(button);

    // Programmatic focus where :focus-visible is false does not show a tooltip.
    vi.spyOn(button, "matches").mockImplementation((sel) => (sel === ":focus-visible" ? false : origMatches(sel)));
    fireEvent.focus(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Keyboard focus (:focus-visible is true) opens the tooltip.
    vi.spyOn(button, "matches").mockImplementation((sel) => (sel === ":focus-visible" ? true : origMatches(sel)));
    fireEvent.focus(button);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Search");
  });

  it("supports multiple Tips under a single shared TooltipProvider", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <Tip label="First action">
          <Button type="button">First</Button>
        </Tip>
        <Tip label="Second action">
          <Button type="button">Second</Button>
        </Tip>
      </div>,
    );

    await user.tab();
    expect((await screen.findByRole("tooltip")).textContent).toBe("First action");

    await user.tab();
    expect((await screen.findByRole("tooltip")).textContent).toBe("Second action");
  });
});
