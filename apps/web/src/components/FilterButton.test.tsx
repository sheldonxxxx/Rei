import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { FilterButton, FilterChips } from "./FilterButton.tsx";

describe("FilterButton", () => {
  it("opens filter popover on click and shows tooltip on hover", async () => {
    const user = userEvent.setup();
    render(
      <FilterButton active>
        <div>Type options</div>
      </FilterButton>,
    );

    const btn = screen.getByRole("button", { name: "Filters" });
    expect(btn.getAttribute("data-variant")).toBe("secondary");

    await user.hover(btn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Filters");

    await user.click(btn);
    expect(await screen.findByText("Type options")).toBeTruthy();
  });
});

describe("FilterChips", () => {
  it("removes individual chips and clears all", () => {
    const removeType = vi.fn();
    const removeOrigin = vi.fn();
    const clearAll = vi.fn();
    render(
      <FilterChips
        chips={[
          { key: "type", label: "Type: PDF", onRemove: removeType },
          { key: "origin", label: "Origin: Uploaded", onRemove: removeOrigin },
        ]}
        onClearAll={clearAll}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove Type: PDF filter" }));
    expect(removeType).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(clearAll).toHaveBeenCalledTimes(1);
  });
});
