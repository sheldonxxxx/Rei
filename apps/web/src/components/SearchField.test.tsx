import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { SearchField } from "./SearchField.tsx";

function ControlledSearch({ initial = "", onEscape }: { initial?: string; onEscape?: () => void }) {
  const [value, setValue] = useState(initial);
  return <SearchField value={value} onChange={setValue} label="Search items" onEscape={onEscape} />;
}

describe("SearchField", () => {
  it("clears when Clear search is clicked and shows tooltip on hover", async () => {
    const user = userEvent.setup();
    render(<ControlledSearch initial="notes" />);

    const input = screen.getByRole("searchbox", { name: "Search items" }) as HTMLInputElement;
    expect(input.value).toBe("notes");

    const clearBtn = screen.getByRole("button", { name: "Clear search" });
    await user.hover(clearBtn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Clear search");

    fireEvent.click(clearBtn);
    expect(input.value).toBe("");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("clears on Escape and calls onEscape", () => {
    const onEscape = vi.fn();
    render(<ControlledSearch initial="draft" onEscape={onEscape} />);

    const input = screen.getByRole("searchbox", { name: "Search items" }) as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});
