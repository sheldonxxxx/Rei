import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { InlineAlert } from "./InlineAlert.tsx";

describe("InlineAlert", () => {
  it("renders error tone with role=alert and optional Try again action", () => {
    const onRetry = vi.fn();
    render(<InlineAlert onRetry={onRetry}>Could not load items.</InlineAlert>);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not load items.");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders attention tone with role=status", () => {
    render(<InlineAlert tone="attention">Paused after 3 failures.</InlineAlert>);
    expect(screen.getByRole("status").textContent).toContain("Paused after 3 failures.");
  });
});
