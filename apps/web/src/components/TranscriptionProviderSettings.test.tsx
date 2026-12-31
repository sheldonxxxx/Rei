import type { ProviderConnection, SaveProviderConnectionRequest } from "@rei/protocol";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { TranscriptionProviderSettings } from "./TranscriptionProviderSettings.tsx";

const chat: ProviderConnection = {
  id: "custom-chat",
  kind: "openai-compatible",
  name: "My chat connection",
  auth: "api_key",
  connected: true,
  models: ["chat"],
};
const speech: ProviderConnection = {
  id: "speech",
  kind: "transcription",
  name: "Speech API",
  auth: "api_key",
  connected: true,
  baseUrl: "https://speech.example/v1",
  models: ["whisper-1"],
};

function fakeApi(connections: ProviderConnection[]) {
  return {
    getProviders: vi.fn().mockResolvedValue({ connections }),
    removeProvider: vi.fn().mockResolvedValue(undefined),
    scanProviderModels: vi.fn().mockResolvedValue({ models: ["whisper-1"] }),
    saveProvider: vi.fn(
      async (input: SaveProviderConnectionRequest): Promise<ProviderConnection> => ({
        id: input.id ?? "local-stt",
        name: input.name,
        kind: input.kind,
        auth: "api_key",
        connected: true,
        baseUrl: input.baseUrl!,
        models: input.models!,
      }),
    ),
  };
}

it("lists only transcription connections and adds one from a scan, pointing chat models that take audio elsewhere", async () => {
  const api = fakeApi([chat]);
  render(<TranscriptionProviderSettings api={api} />);
  await screen.findByText("No transcription providers connected.");
  expect(screen.queryByText(chat.name)).toBeNull();
  expect(screen.queryByRole("combobox", { name: "API" })).toBeNull();
  expect(screen.getByText(/Settings → Models → Audio input/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local speech" } });
  fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "http://speech.local/v1" } });
  fireEvent.change(screen.getByLabelText("API key (optional)"), { target: { value: "test-transcription-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Scan models" }));
  await screen.findByText(/Found 1 models/);
  expect(api.scanProviderModels).toHaveBeenCalledWith({
    baseUrl: "http://speech.local/v1",
    apiKey: "test-transcription-key",
  });
  fireEvent.click(screen.getByRole("button", { name: "Save transcription provider" }));
  await screen.findByText("Saved Local speech.");
  expect(api.saveProvider).toHaveBeenCalledWith({
    kind: "transcription",
    name: "Local speech",
    baseUrl: "http://speech.local/v1",
    models: ["whisper-1"],
    apiKey: "test-transcription-key",
  });
  expect(screen.getByText("local-stt")).toBeTruthy();
  // The key is write-only: the form is cleared after saving.
  expect((screen.getByLabelText("API key (optional)") as HTMLInputElement).value).toBe("");
});

it("edits a saved provider without resending its key, and removes it", async () => {
  const api = fakeApi([chat, speech]);
  render(<TranscriptionProviderSettings api={api} />);
  await screen.findByText("Speech API");
  expect(screen.getByText("whisper-1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Edit Speech API" }));
  expect(screen.getByText("Leave blank to keep the saved key.")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Speech" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved Speech.");
  expect(api.saveProvider).toHaveBeenCalledWith({
    id: "speech",
    kind: "transcription",
    name: "Speech",
    baseUrl: "https://speech.example/v1",
    models: ["whisper-1"],
  });

  fireEvent.click(screen.getByRole("button", { name: "Edit Speech" }));
  fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://other.example/v1" } });
  expect(screen.getByText(/a saved key is not sent to a new URL/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Remove Speech" }));
  expect(await screen.findByRole("alertdialog", { name: "Remove Speech?" })).toBeTruthy();
  expect(api.removeProvider).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove provider" }));
  await screen.findByText("Removed Speech.");
  expect(api.removeProvider).toHaveBeenCalledWith("speech");
  await waitFor(() => expect(screen.getByText("No transcription providers connected.")).toBeTruthy());
});

it("asks for a model before saving", async () => {
  const api = fakeApi([]);
  render(<TranscriptionProviderSettings api={api} />);
  await screen.findByText("No transcription providers connected.");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Speech" } });
  fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://speech.example/v1" } });
  fireEvent.submit(screen.getByRole("button", { name: "Save transcription provider" }).closest("form")!);
  expect((await screen.findByRole("alert")).textContent).toBe("Add at least one model ID.");
  expect(api.saveProvider).not.toHaveBeenCalled();
});
