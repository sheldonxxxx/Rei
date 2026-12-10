import type { ProviderConnection } from "@rei/protocol";
import { isChatProviderKind } from "@rei/protocol";
import { describe, expect, it } from "vitest";
import { createModelRuntime } from "../src/pi/models.ts";

describe("transcription providers", () => {
  const chat: ProviderConnection = {
    id: "custom",
    name: "Custom",
    kind: "openai-compatible",
    auth: "api_key",
    connected: true,
    baseUrl: "https://chat.example/v1",
    models: ["chat-model"],
  };
  const transcription: ProviderConnection = {
    id: "speech",
    name: "Speech",
    kind: "transcription",
    auth: "api_key",
    connected: true,
    baseUrl: "https://speech.example/v1",
    models: ["whisper-1"],
  };

  it("never become Rei chat models or appear in the model pickers", async () => {
    const runtime = await createModelRuntime({ mode: "gateway" });
    await runtime.configureProviders([chat, transcription]);
    expect(runtime.selectableModels()).toEqual(["custom/chat-model"]);
    expect(Object.keys(runtime.selectableLabels())).not.toContain("speech/whisper-1");
    expect(runtime.models.getProvider("speech")).toBeUndefined();
    expect(runtime.models.getModel("speech", "whisper-1")).toBeUndefined();
  });

  it("keeps chat models flagged for audio input as ordinary chat models", async () => {
    const runtime = await createModelRuntime({ mode: "gateway" });
    await runtime.configureProviders([{ ...chat, audioInput: ["chat-model"] }]);
    expect(runtime.selectableModels()).toEqual(["custom/chat-model"]);
    expect(runtime.models.getModel("custom", "chat-model")?.api).toBe("openai-completions");
  });

  it("counts only OpenAI and custom endpoints as chat provider kinds", () => {
    expect(
      ["openai", "openai-compatible", "decision", "transcription"].filter((kind) => isChatProviderKind(kind as never)),
    ).toEqual(["openai", "openai-compatible"]);
  });
});
