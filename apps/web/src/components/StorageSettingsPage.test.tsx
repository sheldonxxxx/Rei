import type { StorageSettings } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { StorageSettingsPage } from "./StorageSettingsPage.tsx";

const GB = 1024 ** 3;
const base: StorageSettings = {
  traceDays: null,
  usage: { traces: 3 * GB, chats: 0.5 * GB, database: 0.25 * GB, files: GB, backupCopy: 0, other: 1024 },
  measuredAt: Date.now(),
  disk: { freeBytes: 34 * GB, totalBytes: 60 * GB, low: false },
};
const api = (initial: StorageSettings) => ({
  getStorage: vi.fn().mockResolvedValue(initial),
  updateStorage: vi.fn(async ({ traceDays }: { traceDays: number | null }) => ({ ...initial, traceDays })),
});

describe("StorageSettingsPage", () => {
  it("lists what takes space, largest first, and leaves out what takes none", async () => {
    render(<StorageSettingsPage api={api(base)} />);
    expect(await screen.findByText(/34 GB free of 60 GB/)).toBeTruthy();
    const rows = screen.getAllByRole("listitem").map((row) => row.textContent ?? "");
    expect(rows.map((row) => /^[A-Z][a-z]+/.exec(row)?.[0])).toEqual(["Traces", "Files", "Chats", "Database", "Other"]);
    expect(rows[0]).toContain("3.0 GB");
  });

  it("asks before a limit that deletes traces, and does nothing when the answer is no", async () => {
    const a = api(base);
    render(<StorageSettingsPage api={a} />);
    const select = await screen.findByLabelText("Keep traces");
    fireEvent.change(select, { target: { value: "90" } });
    expect(await screen.findByText("Delete traces older than 90 days?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep them" }));
    expect(a.updateStorage).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "90" } });
    fireEvent.click(await screen.findByRole("button", { name: "Delete old traces" }));
    await waitFor(() => expect(a.updateStorage).toHaveBeenCalledWith({ traceDays: 90 }));
  });

  it("saves a longer limit at once, since it deletes nothing", async () => {
    const a = api({ ...base, traceDays: 90 });
    render(<StorageSettingsPage api={a} />);
    fireEvent.change(await screen.findByLabelText("Keep traces"), { target: { value: "keep" } });
    await waitFor(() => expect(a.updateStorage).toHaveBeenCalledWith({ traceDays: null }));
  });

  it("says when the disk is nearly full", async () => {
    render(<StorageSettingsPage api={api({ ...base, disk: { freeBytes: 2 * GB, totalBytes: 60 * GB, low: true } })} />);
    expect((await screen.findByRole("status")).textContent).toContain("Rei stops working when it is full.");
  });
});
