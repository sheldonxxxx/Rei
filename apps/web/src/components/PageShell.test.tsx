import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/primitives/button.tsx";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { PageShell } from "./PageShell.tsx";

describe("PageShell", () => {
  it("renders title, actions, and BackButton with accessible name and tooltip", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    render(
      <PageShell title="Trigger" backLabel="Back to Triggers" onBack={onBack} actions={<Button size="sm">Save</Button>}>
        <p>Body content</p>
      </PageShell>,
    );

    expect(screen.getByRole("heading", { level: 3, name: "Trigger" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByText("Body content")).toBeTruthy();

    const back = screen.getByRole("button", { name: "Back to Triggers" });
    await user.hover(back);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Back to Triggers");

    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
