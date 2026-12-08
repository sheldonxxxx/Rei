import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { BackButton } from "./BackButton.tsx";

describe("BackButton", () => {
  it("uses Back as the default accessible name and tooltip and fires onClick", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<BackButton onClick={onClick} />);

    const btn = screen.getByRole("button", { name: "Back" });
    await user.hover(btn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Back");

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("supports a custom label and href link", async () => {
    const user = userEvent.setup();
    render(<BackButton label="Back to Spaces" href="/spaces" />);

    const link = screen.getByRole("link", { name: "Back to Spaces" });
    expect(link.getAttribute("href")).toBe("/spaces");

    await user.hover(link);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Back to Spaces");
  });
});
