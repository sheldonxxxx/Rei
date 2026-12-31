import type { ProviderConnection, SaveProviderConnectionRequest } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import { ApiError } from "../api/client.ts";
import { ProvidersPage } from "./ProvidersPage.tsx";

const endpoint: ProviderConnection = {
  id: "custom-one",
  name: "Local AI",
  kind: "openai-compatible",
  auth: "api_key",
  connected: true,
  baseUrl: "https://llm.example/v1",
  models: ["model-a"],
};

function makeApi(initialRows: ProviderConnection[] = [endpoint]) {
  let rows = initialRows;
  return {
    scanProviderModels: vi.fn().mockResolvedValue({ models: ["tiny-chat"] }),
    getProviders: vi.fn(async () => ({ connections: rows })),
    saveProvider: vi.fn(async (input: SaveProviderConnectionRequest) => {
      rows = [{ ...endpoint, ...input, id: input.id ?? endpoint.id }];
      return rows[0]!;
    }),
    removeProvider: vi.fn(async () => {
      rows = [];
    }),
    startOpenAiOAuth: vi.fn().mockResolvedValue({ authorizationUrl: "https://auth.openai.com/authorize" }),
    getOpenAiOAuthStatus: vi.fn().mockResolvedValue({ pending: true }),
    submitOpenAiOAuthCallback: vi.fn().mockResolvedValue({ ok: true }),
    cancelOpenAiOAuth: vi.fn().mockResolvedValue(undefined),
  };
}

describe("ProvidersPage", () => {
  it("scans a custom endpoint before saving and allows reviewing its model IDs", async () => {
    const api = makeApi([]);
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("No providers connected yet.");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai-compatible" } });
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "http://host.docker.internal:18000/v1" } });
    fireEvent.change(screen.getByLabelText("API key (optional)"), { target: { value: "local-test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Scan models" }));
    await screen.findByRole("status");
    expect(api.scanProviderModels).toHaveBeenCalledWith({
      baseUrl: "http://host.docker.internal:18000/v1",
      apiKey: "local-test-key",
    });
    expect(screen.getByRole("button", { name: "Remove tiny-chat" })).toBeTruthy();
    expect(api.saveProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ models: ["tiny-chat"] })),
    );
  });

  it("edits saved connections without sending the existing secret back to the browser", async () => {
    const api = makeApi();
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("Local AI");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My local endpoint" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith({
        id: "custom-one",
        name: "My local endpoint",
        kind: "openai-compatible",
        baseUrl: endpoint.baseUrl,
        api: "chat",
        models: ["model-a"],
      }),
    );
  });

  it("saves a custom endpoint with the Responses API when the user chooses it", async () => {
    const api = makeApi([]);
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("No providers connected yet.");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai-compatible" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Responses host" } });
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://llm.example/v1" } });
    expect((screen.getByLabelText("API") as HTMLSelectElement).value).toBe("chat");
    fireEvent.change(screen.getByLabelText("API"), { target: { value: "responses" } });
    fireEvent.change(screen.getByLabelText("Model IDs"), { target: { value: "model-a" } });
    fireEvent.keyDown(screen.getByLabelText("Model IDs"), { key: "Enter" });
    expect(screen.getByText(/Requests use Responses/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));

    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "openai-compatible", api: "responses", models: ["model-a"] }),
      ),
    );
  });

  it("shows the saved API choice when editing a Responses endpoint", async () => {
    const api = makeApi([{ ...endpoint, api: "responses" }]);
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("Local AI");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("API") as HTMLSelectElement).value).toBe("responses");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ api: "responses" })));
  });

  it("offers OpenAI, OpenCode Go and custom OpenAI-compatible connections", async () => {
    render(<ProvidersPage api={makeApi() as never} />);
    const selector = await screen.findByLabelText("Provider");
    expect(selector.textContent).toContain("OpenAI");
    expect(selector.textContent).toContain("OpenCode Go");
    expect(selector.textContent).toContain("Custom OpenAI-compatible endpoint");
  });

  it("saves OpenCode Go as a fixed endpoint that requires its key and lets you choose the API", async () => {
    const api = makeApi([]);
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("No providers connected yet.");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "opencode-go" } });
    const url = screen.getByLabelText("Base URL") as HTMLInputElement;
    expect(url.value).toBe("https://opencode.ai/inference/go/openai/v1");
    expect(url.readOnly).toBe(true);
    const apiSelect = screen.getByLabelText("API") as HTMLSelectElement;
    expect(apiSelect.value).toBe("chat");
    fireEvent.change(apiSelect, { target: { value: "responses" } });
    const key = screen.getByLabelText("OpenCode Go API key");
    expect((key as HTMLInputElement).required).toBe(true);
    fireEvent.change(key, { target: { value: "go-test-key" } });
    fireEvent.change(screen.getByLabelText("Model IDs"), { target: { value: "gpt-5" } });
    fireEvent.keyDown(screen.getByLabelText("Model IDs"), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));

    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith({
        name: "OpenCode Go",
        kind: "openai-compatible",
        apiKey: "go-test-key",
        baseUrl: "https://opencode.ai/inference/go/openai/v1",
        api: "responses",
        models: ["gpt-5"],
      }),
    );
  });

  it("explains how to return the OAuth callback before opening ChatGPT", async () => {
    const api = makeApi([]);
    api.getOpenAiOAuthStatus.mockResolvedValue({ pending: false });
    const popup = {
      closed: false,
      opener: null,
      location: { href: "about:blank" },
      close: vi.fn(),
    } as unknown as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(popup);
    render(<ProvidersPage api={api as never} />);

    fireEvent.change(await screen.findByLabelText("Sign-in method"), { target: { value: "oauth" } });
    fireEvent.click(await screen.findByRole("button", { name: "Use ChatGPT subscription" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("list", { name: "ChatGPT sign-in steps" })).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByText("Continue opens ChatGPT in a new tab. Sign in there.")).toBeTruthy();
    expect(screen.queryByText(/Keep this Rei page open/i)).toBeNull();
    expect(screen.getAllByRole("listitem")[1]?.textContent).toContain("copy its full URL from the address bar");
    expect(api.startOpenAiOAuth).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Continue to ChatGPT" }));
    await waitFor(() => expect(api.startOpenAiOAuth).toHaveBeenCalledOnce());
    expect(open).toHaveBeenCalledOnce();
    expect(await screen.findByLabelText("Redirect URL")).toBeTruthy();
  });

  it("requires an API key when changing an existing ChatGPT connection to API-key auth", async () => {
    const openai: ProviderConnection = {
      id: "openai",
      name: "OpenAI",
      kind: "openai",
      auth: "oauth",
      connected: true,
      models: [],
    };
    const api = makeApi([openai]);
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("OpenAI · ChatGPT");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Sign-in method"), { target: { value: "api_key" } });
    const key = screen.getByLabelText("OpenAI API key");
    expect((key as HTMLInputElement).required).toBe(true);
    fireEvent.change(key, { target: { value: "sk-new-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith({
        id: "openai",
        name: "OpenAI",
        kind: "openai",
        auth: "api_key",
        apiKey: "sk-new-key",
      }),
    );
  });

  it("adds a Gemini provider: one key, a scan that sorts chat and image models, and both lists saved", async () => {
    const api = makeApi([]);
    api.scanProviderModels.mockResolvedValue({
      models: ["gemini-3-flash"],
      imageModels: ["gemini-nano-banana-3"],
      otherModels: ["gemini-3-tts"],
      modelInfo: { "gemini-3-flash": { contextWindow: 1048576 } },
    });
    render(<ProvidersPage api={api as never} />);
    await screen.findByText("No providers connected yet.");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "gemini" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Gemini");
    // The base URL is fixed, so the editor does not show it.
    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(screen.getByRole("button", { name: "Scan models" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("AI Studio API key"), { target: { value: "test-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Scan models" }));
    await screen.findByText("Found 2 models. Review the IDs before saving.");
    expect(api.scanProviderModels).toHaveBeenCalledWith({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "test-key",
      kind: "gemini",
    });
    expect(screen.getByRole("button", { name: "Remove gemini-3-flash" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove gemini-nano-banana-3" })).toBeTruthy();
    expect(screen.getByText(/not used by Rei: gemini-3-tts/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith({
        name: "Gemini",
        kind: "gemini",
        apiKey: "test-key",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        models: ["gemini-3-flash"],
        imageModels: ["gemini-nano-banana-3"],
        modelInfo: { "gemini-3-flash": { contextWindow: 1048576 } },
      }),
    );
  });

  it("opens the editor of the provider the Images tab links to, keeping the saved key", async () => {
    const gemini: ProviderConnection = {
      id: "gemini",
      name: "Gemini",
      kind: "gemini",
      auth: "api_key",
      connected: true,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      models: ["gemini-3-flash"],
      imageModels: ["gemini-nano-banana-3"],
    };
    const api = makeApi([gemini]);
    render(<ProvidersPage api={api as never} editId="gemini" />);
    await screen.findByText("Edit provider");
    expect(screen.getByText("Gemini · 1 chat, 1 image models")).toBeTruthy();
    expect(screen.getByText("Leave blank to keep the current key.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(api.saveProvider).toHaveBeenCalledWith(
        expect.objectContaining({ id: "gemini", kind: "gemini", imageModels: ["gemini-nano-banana-3"] }),
      ),
    );
    expect(api.saveProvider.mock.calls[0]![0]).not.toHaveProperty("apiKey");
  });
});

it("refreshes provider connections and notifies onboarding after a pasted OAuth callback completes", async () => {
  vi.useFakeTimers();
  try {
    const api = makeApi([]);
    const changed = vi.fn();
    api.getOpenAiOAuthStatus.mockResolvedValue({ pending: false });
    const popup = {
      closed: false,
      opener: null,
      location: { href: "about:blank" },
      close: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    render(<ProvidersPage api={api as never} onChanged={changed} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("Sign-in method"), { target: { value: "oauth" } });
    fireEvent.click(screen.getByRole("button", { name: "Use ChatGPT subscription" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue to ChatGPT" }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("Redirect URL"), {
      target: { value: "http://127.0.0.1:1455/auth/callback?test" },
    });
    api.getProviders.mockResolvedValue({
      connections: [{ id: "openai", kind: "openai", name: "OpenAI", auth: "oauth", connected: true, models: [] }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }));
    await act(async () => {});
    expect((screen.getByLabelText("Redirect URL") as HTMLInputElement).value).toBe("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText("OpenAI · ChatGPT")).toBeTruthy();
    expect(changed).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Redirect URL")).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("asks before it removes a provider, and shows a refusal in the dialog", async () => {
  const api = makeApi();
  api.removeProvider.mockRejectedValueOnce(new ApiError(409, "in_use", "Rei uses its models."));
  render(<ProvidersPage api={api as never} />);
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Remove Local AI?" });
  expect(api.removeProvider).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove provider" }));
  expect(await within(dialog).findByText(/Rei uses its models/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove provider" }));
  expect(await screen.findByText("No providers connected yet.")).toBeTruthy();
});
