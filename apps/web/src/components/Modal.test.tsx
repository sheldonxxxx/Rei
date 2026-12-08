import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/primitives/button.tsx";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { ConfirmDialog } from "./dialogParts.tsx";
import { CompactModal, Modal } from "./Modal.tsx";

function ModalHarness({ busy = false, wide = true }: { busy?: boolean; wide?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)}>
        Open modal
      </Button>
      {open && (
        <Modal title="Sample modal" busy={busy} wide={wide} onClose={() => setOpen(false)}>
          <p>Modal content</p>
        </Modal>
      )}
    </>
  );
}

function CompactModalHarness({ busy = false }: { busy?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" onClick={() => setOpen(true)}>
        Open compact
      </Button>
      {open && (
        <CompactModal title="Compact action" busy={busy} onClose={() => setOpen(false)}>
          <p>Compact content</p>
        </CompactModal>
      )}
    </>
  );
}

describe("Modal", () => {
  it("calls onClose on Escape when mounted directly", () => {
    const onClose = vi.fn();
    render(
      <Modal title="Direct modal" onClose={onClose}>
        <p>Direct</p>
      </Modal>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens, closes via Close button and Escape, and returns focus to the opener", async () => {
    render(<ModalHarness />);
    const opener = screen.getByRole("button", { name: "Open modal" });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole("dialog", { name: "Sample modal" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));

    fireEvent.click(opener);
    expect(await screen.findByRole("dialog", { name: "Sample modal" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("renders a full-height phone sheet when wide is false", async () => {
    render(<ModalHarness wide={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Open modal" }));
    const dialog = await screen.findByRole("dialog", { name: "Sample modal" });
    expect(dialog.getAttribute("data-slot")).toBe("sheet-content");
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("blocks Escape and Close button when busy", async () => {
    const onClose = vi.fn();
    render(
      <Modal title="Saving" busy onClose={onClose}>
        <p>Working…</p>
      </Modal>,
    );
    expect(await screen.findByRole("dialog", { name: "Saving" })).toBeTruthy();
    const closeBtn = screen.getByRole("button", { name: "Close" }) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(true);
    fireEvent.click(closeBtn);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("CompactModal", () => {
  it("opens, closes cleanly, returns focus, and respects busy", async () => {
    render(<CompactModalHarness />);
    const opener = screen.getByRole("button", { name: "Open compact" });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole("dialog", { name: "Compact action" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));

    const onClose = vi.fn();
    render(
      <CompactModal title="Locked" busy onClose={onClose}>
        <p>Busy</p>
      </CompactModal>,
    );
    expect(await screen.findByRole("dialog", { name: "Locked" })).toBeTruthy();
    const closeBtns = screen.getAllByRole("button", { name: "Close" });
    expect((closeBtns.at(-1) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog", () => {
  it("focuses Cancel by default", async () => {
    render(
      <ConfirmDialog
        title="Delete item?"
        description="This cannot be undone."
        confirmLabel="Delete permanently"
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
  });

  it("blocks Escape while busy", async () => {
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        title="Deleting item"
        description="Working…"
        confirmLabel="Delete permanently"
        busy
        onCancel={onCancel}
        onConfirm={() => {}}
      />,
    );
    expect(await screen.findByRole("alertdialog", { name: "Deleting item" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
  });
});
