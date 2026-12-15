import type { Device, Session } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import { type Api, ApiError } from "../api/client.ts";
import { session } from "../test/fixtures.ts";
import { WorkspaceChip } from "./WorkspaceChip.tsx";

const FOLDERS = [
  { key: "app", name: "App", path: "/Users/me/code/app", readOnly: false },
  { key: "docs", name: "Docs", path: "/Users/me/docs", readOnly: true },
];

const mac = (over: Partial<Device> = {}): Device => ({
  id: "dev_mac",
  label: "MacBook",
  kind: "macos",
  createdAt: 1,
  lastSeenAt: 1,
  current: false,
  active: false,
  channels: [],
  link: {
    online: true,
    offers: {
      browser: null,
      mcp: [],
      workspace: {
        folders: FOLDERS,
        os: "macos",
        shell: "/bin/zsh",
        home: "/Users/me",
        sandboxNetwork: false,
        envVersion: "1",
      },
    },
  },
  ...over,
});

function setup(devices: Device[], s: Session = session(), updateSession = vi.fn().mockResolvedValue({ session: s })) {
  const getDevices = vi.fn().mockResolvedValue({ devices });
  const api = { getDevices, updateSession } as unknown as Api;
  render(<WorkspaceChip api={api} session={s} />);
  return { getDevices, updateSession };
}

const chip = () => screen.findByRole("button", { name: /^Works in:/ });
const openChip = async () => {
  fireEvent.click(await chip());
  return screen.findByRole("listbox", { name: "Folders" });
};

describe("WorkspaceChip", () => {
  it("is hidden when no device lends a folder and the chat is in the sandbox", async () => {
    const { getDevices } = setup([
      mac({ link: null, kind: "web" }),
      mac({ id: "off", link: { online: false } }),
      mac({
        id: "none",
        link: { online: true, offers: { browser: null, mcp: [], workspace: null } },
      }),
    ]);
    await waitFor(() => expect(getDevices).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("button", { name: /^Works in:/ })).toBeNull();
  });

  it("lists the sandbox and each online device's folders, marking the current choice", async () => {
    setup([mac()]);
    expect((await chip()).textContent).toBe("Sandbox");
    const list = await openChip();
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    expect(within(list).getByText("MacBook")).toBeTruthy();
    expect(within(list).getByText("/Users/me/code/app")).toBeTruthy();
    expect(within(list).getByText("Read only")).toBeTruthy();
    expect(within(list).getAllByText("Read only")).toHaveLength(1);
  });

  it("filters by folder name, path and device name", async () => {
    setup([mac()]);
    const list = await openChip();
    const search = screen.getByRole("searchbox", { name: "Search folders" });
    fireEvent.change(search, { target: { value: "docs" } });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining("Docs")]);
    fireEvent.change(search, { target: { value: "code/app" } });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([expect.stringContaining("App")]);
    fireEvent.change(search, { target: { value: "macbook" } });
    expect(within(list).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(within(list).getByText("No folders match.")).toBeTruthy();
  });

  it("moves the chat into a folder with PATCH { workspace: { deviceId, folderKey } }", async () => {
    const { updateSession } = setup([mac()]);
    const list = await openChip();
    fireEvent.click(within(list).getByRole("option", { name: /Docs/ }));
    await waitFor(() =>
      expect(updateSession).toHaveBeenCalledWith("s1", { workspace: { deviceId: "dev_mac", folderKey: "docs" } }),
    );
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("shows the current folder, and choosing Sandbox clears the workspace", async () => {
    const s = session({
      workspace: { deviceId: "dev_mac", folderKey: "app", folderName: "App", deviceLabel: "MacBook" },
    });
    const { updateSession } = setup([mac()], s);
    expect((await chip()).textContent).toBe("App · MacBook");
    const list = await openChip();
    expect(within(list).getByRole("option", { name: /App/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(list).getByRole("option", { name: /Sandbox/ }));
    await waitFor(() => expect(updateSession).toHaveBeenCalledWith("s1", { workspace: null }));
  });

  it("keeps the current choice as a disabled Offline entry when its device is offline, and still shows the chip", async () => {
    const s = session({
      workspace: { deviceId: "dev_mac", folderKey: "app", folderName: "App", deviceLabel: "MacBook" },
    });
    setup([mac({ link: { online: false } })], s);
    const list = await openChip();
    const entry = within(list).getByRole("option", { name: /App/ }) as HTMLButtonElement;
    expect(entry.disabled).toBe(true);
    expect(entry.getAttribute("aria-selected")).toBe("true");
    expect(within(entry).getByText("Offline")).toBeTruthy();
  });

  it.each([
    [400, "bad_workspace", "That folder isn't lent right now."],
    [
      409,
      "workspace_busy",
      "Wait for this chat and its branches to finish, or stop them, before changing where it works.",
    ],
  ])("shows the server's message inline on %s", async (status, code, message) => {
    const updateSession = vi.fn().mockRejectedValue(new ApiError(status, code, message));
    setup([mac()], session(), updateSession);
    const list = await openChip();
    fireEvent.click(within(list).getByRole("option", { name: /App/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("fetches devices on mount and again each time the menu opens", async () => {
    const { getDevices } = setup([mac()]);
    await chip();
    expect(getDevices).toHaveBeenCalledTimes(1);
    await openChip();
    expect(getDevices).toHaveBeenCalledTimes(2);
  });
});
