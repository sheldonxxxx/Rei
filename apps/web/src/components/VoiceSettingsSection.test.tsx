import type { VoiceSettings } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { VoiceSettingsSection } from "./VoiceSettingsSection.tsx";

const initial: VoiceSettings = {
  voiceModel: null,
  mode: "smart",
  language: "",
  vocabulary: ["Rei"],
  autoSend: false,
  models: [
    {
      id: "gem/gemini-transcribe-live-1",
      provider: "gem",
      providerName: "Gemini",
      model: "gemini-transcribe-live-1",
      api: "gemini-live",
      streaming: true,
      supportsSmart: true,
    },
    {
      id: "whisper/whisper-1",
      provider: "whisper",
      providerName: "Whisper",
      model: "whisper-1",
      api: "transcriptions",
      streaming: false,
      supportsSmart: false,
    },
  ],
};

describe("VoiceSettingsSection", () => {
  it("loads available live and batch models, updates defaults, and saves", async () => {
    const api = {
      getVoiceSettings: vi.fn().mockResolvedValue(initial),
      updateVoiceSettings: vi.fn(async (patch) => ({ ...initial, ...patch })),
    };
    render(<VoiceSettingsSection api={api} />);
    await screen.findByLabelText("Voice model");
    expect(screen.getByText(/Gemini · gemini-transcribe-live-1 \(Live preview\)/)).toBeTruthy();
    expect(screen.getByText(/Whisper · whisper-1 \(Final text only\)/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Voice model"), { target: { value: "gem/gemini-transcribe-live-1" } });
    fireEvent.change(screen.getByLabelText("Output style"), { target: { value: "verbatim" } });
    fireEvent.change(screen.getByLabelText("Language hint (optional)"), { target: { value: "en-US" } });
    fireEvent.click(screen.getByRole("button", { name: "Save voice settings" }));

    await screen.findByText("Saved voice input settings.");
    await waitFor(() =>
      expect(api.updateVoiceSettings).toHaveBeenCalledWith({
        voiceModel: "gem/gemini-transcribe-live-1",
        mode: "verbatim",
        language: "en-US",
        vocabulary: ["Rei"],
        autoSend: false,
      }),
    );
  });
});
