import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { InlineEditTitle } from "./InlineEditTitle.tsx";

describe("InlineEditTitle", () => {
  it("shows edit tooltip, enters edit mode on click, commits on Enter, and cancels on Escape", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<InlineEditTitle value="Trip Plan" label="Space title" onSave={onSave} />);

    const btn = screen.getByRole("button", { name: "Trip Plan" });
    await user.hover(btn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Click to rename");

    fireEvent.click(btn);
    const input = screen.getByRole("textbox", { name: "Space title" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  Kyoto Plan  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSave).toHaveBeenCalledWith("Kyoto Plan");

    // Re-enter edit mode and press Escape without saving.
    fireEvent.click(screen.getByRole("button", { name: "Trip Plan" }));
    const secondInput = screen.getByRole("textbox", { name: "Space title" });
    fireEvent.change(secondInput, { target: { value: "Discarded" } });
    fireEvent.keyDown(secondInput, { key: "Escape" });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Trip Plan" })).toBeTruthy();
  });
});
