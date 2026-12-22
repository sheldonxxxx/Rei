import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import { FirstTimeSetupDialog } from "./FirstTimeSetupDialog.tsx";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

function fakeApi(overrides: Record<string, unknown> = {}) {
  return {
    getOpenAiOAuthStatus: vi.fn().mockResolvedValue({ pending: false }),
    getModelSettings: vi
      .fn()
      .mockResolvedValue({ fast: { model: "test" }, standard: { model: "test" }, capabilities: [] }),
    getModels: vi.fn().mockResolvedValue({ default: "test", models: ["test"] }),
    getEmbeddingSetup: vi.fn().mockResolvedValue(null),
    getMemorySetup: vi.fn().mockResolvedValue({ enabled: false, available: false, model: null }),
    getSearchSetup: vi.fn().mockResolvedValue({ providers: [], searxngUrl: "" }),
    getProviders: vi.fn().mockResolvedValue({ connections: [] }),
    getIndexStatus: vi.fn().mockResolvedValue({ index: { state: "off", model: null } }),
    getWebSearchStatus: vi.fn().mockResolvedValue({ providers: [] }),
    getFirstTimeSetup: vi.fn().mockResolvedValue({ dismissed: false }),
    updateFirstTimeSetup: vi.fn().mockImplementation(async (req: { dismissed: boolean }) => req),
    ...overrides,
  };
}

const completeStatus = {
  getProviders: vi.fn().mockResolvedValue({ connections: [{ id: "openai", kind: "openai", connected: true }] }),
  getIndexStatus: vi.fn().mockResolvedValue({ index: { state: "ready", model: "m" } }),
  getWebSearchStatus: vi.fn().mockResolvedValue({ providers: [{ id: "x", configured: true }] }),
};

it("guides through three steps, supports going back, and finishes", async () => {
  render(<FirstTimeSetupDialog api={fakeApi() as never} />);
  await screen.findByRole("dialog");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  expect(screen.queryByRole("region", { name: "Memory embeddings" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(screen.getByRole("region", { name: "Memory embeddings" })).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByRole("region", { name: "Model provider" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "3 Search" }));
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("3");
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("stays hidden when the instance has dismissed it, even in a fresh browser", async () => {
  const api = fakeApi({ getFirstTimeSetup: vi.fn().mockResolvedValue({ dismissed: true }) });
  render(<FirstTimeSetupDialog api={api as never} />);
  await waitFor(() => expect(api.getFirstTimeSetup).toHaveBeenCalled());
  expect(api.getProviders).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("stays hidden once setup is complete, without any browser flag", async () => {
  const api = fakeApi(completeStatus);
  render(<FirstTimeSetupDialog api={api as never} />);
  await waitFor(() => expect(api.getWebSearchStatus).toHaveBeenCalled());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["decision", "transcription"])(
  "still asks for a chat provider when only a %s provider is connected",
  async (kind) => {
    const api = fakeApi({
      ...completeStatus,
      getProviders: vi.fn().mockResolvedValue({
        connections: [{ id: "judge", kind, connected: true }],
      }),
    });
    render(<FirstTimeSetupDialog api={api as never} />);
    expect(await screen.findByRole("region", { name: "Model provider" })).toBeTruthy();
    expect(screen.queryByText("judge")).toBeNull();
  },
);

it('saves "Don\'t show again" on the instance when the dialog is closed', async () => {
  const api = fakeApi();
  render(<FirstTimeSetupDialog api={api as never} />);
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("checkbox", { name: "Don’t show again" }));
  fireEvent.click(screen.getByRole("button", { name: "3 Search" }));
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.updateFirstTimeSetup).toHaveBeenCalledWith({ dismissed: true });
});

it('closing without "Don\'t show again" does not save anything on the instance', async () => {
  const api = fakeApi();
  render(<FirstTimeSetupDialog api={api as never} />);
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("button", { name: "3 Search" }));
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.updateFirstTimeSetup).not.toHaveBeenCalled();
});

it("is not ready while no connected provider offers the default model, and is once one is saved", async () => {
  let current = "gpt-6.1-sol";
  const settings = () => ({ default: current, deadlines: {}, capabilities: [] });
  const api = fakeApi({
    getProviders: vi.fn().mockResolvedValue({
      connections: [{ id: "mine", name: "Mine", kind: "openai-compatible", connected: true, models: ["one"] }],
    }),
    getModels: vi.fn().mockImplementation(async () => ({ default: current, models: ["mine/one"] })),
    getModelSettings: vi.fn().mockImplementation(async () => settings()),
    updateModelSettings: vi.fn().mockImplementation(async (patch: { default: string }) => {
      current = patch.default;
      return settings();
    }),
  });
  render(<FirstTimeSetupDialog api={api as never} />);
  const step = within(await screen.findByRole("region", { name: "Model provider" }));
  expect(await step.findByText("Choose a default model")).toBeTruthy();
  expect(step.queryByText("Ready")).toBeNull();

  fireEvent.change(await step.findByLabelText("Default model for new agents"), { target: { value: "mine/one" } });
  fireEvent.submit(step.getByLabelText("Default model for new agents").closest("form")!);
  expect(await step.findByText("Ready")).toBeTruthy();
  expect(step.queryByText("Choose a default model")).toBeNull();
});
