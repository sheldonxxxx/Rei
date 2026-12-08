import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/primitives/dropdown-menu.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/primitives/popover.tsx";
import { ToggleGroup, ToggleGroupItem } from "@/components/primitives/toggle-group.tsx";
import { fireEvent, render, screen } from "@/test/render.tsx";
import { IconButton } from "./IconButton.tsx";

describe("IconButton", () => {
  it("renders ghost icon-sm button with matching accessible name and tooltip", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<IconButton icon="reload" label="Refresh" shortcut="R" onClick={onClick} />);

    const btn = screen.getByRole("button", { name: "Refresh" });
    expect(btn.getAttribute("data-variant")).toBe("ghost");
    expect(btn.getAttribute("data-size")).toBe("icon-sm");
    expect(btn.className).toContain("max-md:size-11");

    await user.hover(btn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("RefreshR");

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("sets aria-pressed and secondary variant when pressed", () => {
    const { rerender } = render(<IconButton icon="pin" label="Pin Space" pressed={false} />);
    const btn = screen.getByRole("button", { name: "Pin Space" });
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(btn.getAttribute("data-variant")).toBe("ghost");

    rerender(<IconButton icon="pin" label="Pin Space" pressed={true} />);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(btn.getAttribute("data-variant")).toBe("secondary");
  });

  it("sets aria-expanded when expanded prop is provided", () => {
    render(<IconButton icon="filter" label="Filter chats" expanded={true} />);
    expect(screen.getByRole("button", { name: "Filter chats" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("works with DropdownMenuTrigger without clobbering data-state or aria-expanded", async () => {
    const user = userEvent.setup();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton icon="more" label="Space options" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Archive</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const trigger = screen.getByRole("button", { name: "Space options" });
    await user.hover(trigger);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Space options");

    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("data-state")).toBe("open");
    expect(await screen.findByRole("menuitem", { name: "Archive" })).toBeTruthy();
  });

  it("works with PopoverTrigger without data-state collision", async () => {
    const user = userEvent.setup();
    render(
      <Popover>
        <PopoverTrigger asChild>
          <IconButton icon="filter" label="Filters" />
        </PopoverTrigger>
        <PopoverContent>Filter options</PopoverContent>
      </Popover>,
    );

    const trigger = screen.getByRole("button", { name: "Filters" });
    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("data-state")).toBe("open");
    expect(await screen.findByText("Filter options")).toBeTruthy();
  });

  it("works with ToggleGroupItem while keeping data-state=on on the button", async () => {
    const user = userEvent.setup();
    render(
      <ToggleGroup type="single" value="grid">
        <ToggleGroupItem value="grid" asChild>
          <IconButton icon="grid" label="Grid" />
        </ToggleGroupItem>
        <ToggleGroupItem value="list" asChild>
          <IconButton icon="list" label="List" />
        </ToggleGroupItem>
      </ToggleGroup>,
    );

    const gridBtn = screen.getByRole("radio", { name: "Grid" });
    expect(gridBtn.getAttribute("data-state")).toBe("on");
    await user.hover(gridBtn);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Grid");
  });

  it("renders a link with tooltip when href is provided", async () => {
    const user = userEvent.setup();
    render(<IconButton icon="back" label="Back to Settings" href="/settings" />);

    const link = screen.getByRole("link", { name: "Back to Settings" });
    expect(link.getAttribute("href")).toBe("/settings");
    expect(link.getAttribute("type")).toBeNull();

    await user.hover(link);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Back to Settings");
  });
});
