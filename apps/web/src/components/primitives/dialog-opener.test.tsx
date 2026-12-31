import { useState } from "react";
import { describe, expect, it } from "vitest";
import { openMenu } from "@/test/menu.ts";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { ConfirmDialog } from "../dialogParts.tsx";
import { Modal } from "../Modal.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu.tsx";

function Page({ alert = false }: { alert?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button">First on the page</button>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button">Options</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={() => setOpen(true)}>Details</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {alert ? (
        open && (
          <ConfirmDialog
            title="Sure?"
            description="This closes it."
            confirmLabel="Yes"
            onConfirm={() => setOpen(false)}
            onCancel={() => setOpen(false)}
          />
        )
      ) : (
        <Modal open={open} title="Details" onClose={() => setOpen(false)} footer={<button type="button">Save</button>}>
          <input aria-label="Name" />
        </Modal>
      )}
    </>
  );
}

const closed = async (name: string) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog") ?? screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(document.activeElement?.textContent).toBe(name));
};

describe("where focus goes when a dialog closes", () => {
  it("returns to what opened it, though the closed dialog was on the page long before", async () => {
    render(<Page />);
    screen.getByText("First on the page").focus();
    const open = screen.getByText("Open");
    open.focus();
    fireEvent.click(open);
    await screen.findByRole("dialog");
    await closed("Open");
  });

  it("returns to the button of the menu it was chosen from", async () => {
    for (const alert of [false, true]) {
      const view = render(<Page alert={alert} />);
      openMenu(screen.getByText("Options"));
      const item = await screen.findByRole("menuitem", { name: "Details" });
      item.focus();
      fireEvent.click(item);
      await screen.findByRole(alert ? "alertdialog" : "dialog");
      await closed("Options");
      view.unmount();
    }
  });
});
