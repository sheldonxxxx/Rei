import type { CheckAudioInputResponse, ProviderConnection } from "@rei/protocol";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { AudioInputSettings } from "./AudioInputSettings.tsx";

const gemini: ProviderConnection = {
  id: "gemini",
  kind: "openai-compatible",
  name: "Gemini",
  auth: "api_key",
  connected: true,
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  models: ["gemini-flash-latest", "gemini-pro-latest"],
  audioInput: ["gemini-flash-latest"],
};
const responses: ProviderConnection = {
  id: "resp",
  kind: "openai-compatible",
  api: "responses",
  name: "Responses endpoint",
  auth: "api_key",
  connected: true,
  models: ["resp-model"],
};
const speech: ProviderConnection = {
  id: "stt",
  kind: "transcription",
  name: "Speech",
  auth: "api_key",
  connected: true,
  models: ["whisper-1"],
};

function fakeApi(connections: ProviderConnection[]) {
  return {
    getProviders: vi.fn().mockResolvedValue({ connections }),
    setAudioInput: vi.fn(
      async (_id: string, model: string, enabled: boolean): Promise<ProviderConnection> => ({
        ...gemini,
        audioInput: enabled ? [...(gemini.audioInput ?? []), model] : [],
      }),
    ),
    checkAudioInput: vi.fn(),
  };
}

it("lists chat providers (including Responses and OpenAI with curated fallback), with their flags, and saves at once", async () => {
  const openaiEmpty: ProviderConnection = {
    id: "openai",
    kind: "openai",
    name: "OpenAI",
    auth: "oauth",
    connected: true,
    models: [],
  };
  const api = fakeApi([gemini, responses, openaiEmpty, speech]);
  render(<AudioInputSettings api={api} />);
  const flash = (await screen.findByRole("checkbox", { name: "gemini-flash-latest" })) as HTMLButtonElement;
  const pro = screen.getByRole("checkbox", { name: "gemini-pro-latest" });
  expect(flash.getAttribute("aria-checked")).toBe("true");
  expect(pro.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("checkbox", { name: "resp-model" })).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "gpt-6.3-astra" })).toBeTruthy();
  expect(screen.queryByText("whisper-1")).toBeNull();
  expect(screen.getByText(/smoke check/)).toBeTruthy();

  fireEvent.click(pro);
  await screen.findByText("Audio input on.");
  expect(api.setAudioInput).toHaveBeenCalledWith("gemini", "gemini-pro-latest", true);
  await waitFor(() =>
    expect(screen.getByRole("checkbox", { name: "gemini-pro-latest" }).getAttribute("aria-checked")).toBe("true"),
  );
});

it("runs an audio check and shows the reply or the provider's error", async () => {
  const api = fakeApi([{ ...gemini, audioInput: [] }]);
  const passed: CheckAudioInputResponse = {
    ok: true,
    message: "A steady tone.",
    connection: { ...gemini, audioInput: ["gemini-pro-latest"] },
  };
  const failed: CheckAudioInputResponse = {
    ok: false,
    message: "HTTP 400: Audio input is not supported for this model.",
    connection: { ...gemini, audioInput: [] },
  };
  api.checkAudioInput.mockResolvedValueOnce(passed).mockResolvedValueOnce(failed);
  render(<AudioInputSettings api={api} />);
  fireEvent.click(await screen.findByRole("button", { name: "Check audio for gemini-pro-latest" }));
  await screen.findByText("Replied: “A steady tone.” Audio input on.");
  expect(api.checkAudioInput).toHaveBeenCalledWith("gemini", "gemini-pro-latest");
  expect(screen.getByRole("checkbox", { name: "gemini-pro-latest" }).getAttribute("aria-checked")).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "Check audio for gemini-flash-latest" }));
  expect((await screen.findByText(/not supported/)).className).toContain("text-destructive");
});

it("says how to add a chat provider when there is none", async () => {
  render(<AudioInputSettings api={fakeApi([speech])} />);
  await screen.findByText(/No chat provider is connected/);
  expect(screen.queryByRole("checkbox")).toBeNull();
});
