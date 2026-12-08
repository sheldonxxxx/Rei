import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { RowButton } from "./RowButton.tsx";

describe("RowButton", () => {
  it("renders a button with row content and handles click and disabled", () => {
    const onClick = vi.fn();
    const { rerender } = render(<RowButton onClick={onClick}>Open item</RowButton>);

    const btn = screen.getByRole("button", { name: "Open item" });
    expect(btn.getAttribute("type")).toBe("button");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <RowButton disabled onClick={onClick}>
        Open item
      </RowButton>,
    );
    expect((screen.getByRole("button", { name: "Open item" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
