import type { Device } from "@rei/protocol";
import { expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { DevicesSettings } from "./DevicesSettings.tsx";

const device = (over: Partial<Device>): Device => ({
  id: "dev_a",
  label: "Safari on macOS",
  kind: "web",
  createdAt: Date.now() - 86_400_000,
  lastSeenAt: Date.now(),
  current: false,
  active: false,
  channels: [],
  link: null,
  ...over,
});

function setup(devices: Device[]) {
  let list = devices;
  const api = {
    getDevices: vi.fn(async () => ({ devices: list })),
    renameDevice: vi.fn(async (id: string, label: string) => {
      list = list.map((d) => (d.id === id ? { ...d, label } : d));
      return list.find((d) => d.id === id)!;
    }),
    revokeDevice: vi.fn(async (id: string) => {
      list = list.filter((d) => d.id !== id);
      return { ok: true as const };
    }),
  };
  const onLogout = vi.fn();
  render(<DevicesSettings api={api} onLogout={onLogout} />);
  return { api, onLogout };
}

it("lists devices with this one marked, the ones in use, and their notification channels", async () => {
  setup([
    device({ id: "dev_here", current: true, active: true }),
    device({
      id: "dev_phone",
      label: "Rei on iPhone",
      kind: "ios",
      active: true,
      channels: [{ id: "ch_1", kind: "apns", state: "not_configured", createdAt: 1 }],
    }),
  ]);
  expect(await screen.findByText("This device")).toBeTruthy();
  expect(screen.getByText("In use")).toBeTruthy();
  expect(screen.getByText(/Apple notifications \(not set up on this server\)/)).toBeTruthy();
});

it("says what a linked device lends, and which native devices are not linked", async () => {
  setup([
    device({ id: "dev_here", current: true }),
    device({
      id: "dev_mac",
      label: "Rei on MacBook",
      kind: "macos",
      link: {
        online: true,
        connectedAt: 1,
        offers: {
          browser: { name: "Chrome", version: "143", extension: "1.0.0" },
          workspace: {
            folders: [
              { key: "a", name: "site", path: "/Users/me/site", readOnly: false },
              { key: "b", name: "notes", path: "/Users/me/notes", readOnly: true },
            ],
            os: "macos",
            shell: "/bin/zsh",
            home: "/Users/me",
            sandboxNetwork: false,
            envVersion: "1.8.0",
          },
          mcp: [{ key: "fs", name: "Files", fingerprint: "0".repeat(64) }],
        },
      },
    }),
    device({ id: "dev_phone", label: "Rei on Pixel", kind: "android", link: { online: false } }),
  ]);
  expect(await screen.findByText(/Lending: Chrome, 2 folders, 1 MCP server/)).toBeTruthy();
  expect(screen.getByText(/Not linked/)).toBeTruthy();
});

it("refreshes while open, so a device linking or disconnecting shows without reopening", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let list = [device({ id: "dev_mac", label: "MacBook", kind: "macos", link: { online: false } })];
    const api = {
      getDevices: vi.fn(async () => ({ devices: list })),
      renameDevice: vi.fn(),
      revokeDevice: vi.fn(),
    };
    render(<DevicesSettings api={api} onLogout={vi.fn()} />);
    expect(await screen.findByText("Not linked")).toBeTruthy();
    list = [
      device({
        id: "dev_mac",
        label: "MacBook",
        kind: "macos",
        link: { online: true, connectedAt: 1, offers: { browser: null, workspace: null, mcp: [] } },
      }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(await screen.findByText("Linked, lending nothing")).toBeTruthy();
    expect(api.getDevices.mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    vi.useRealTimers();
  }
});

it("renames a device", async () => {
  const { api } = setup([device({ id: "dev_here", current: true })]);
  fireEvent.click(await screen.findByRole("button", { name: "Rename Safari on macOS" }));
  fireEvent.change(screen.getByLabelText("Device name"), { target: { value: "Work Mac" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Work Mac")).toBeTruthy();
  expect(api.renameDevice).toHaveBeenCalledWith("dev_here", "Work Mac");
});

it("signs another device out after a confirmation, and signs you out when it is this one", async () => {
  const { api, onLogout } = setup([
    device({ id: "dev_here", current: true }),
    device({ id: "dev_old", label: "Firefox on Windows" }),
  ]);
  fireEvent.click(await screen.findByRole("button", { name: "Sign out Firefox on Windows" }));
  expect(api.revokeDevice).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign out device" }));
  await waitFor(() => expect(screen.queryByText("Firefox on Windows")).toBeNull());
  expect(onLogout).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign out Safari on macOS" }));
  fireEvent.click(screen.getByRole("button", { name: "Sign out here" }));
  await waitFor(() => expect(onLogout).toHaveBeenCalled());
});
