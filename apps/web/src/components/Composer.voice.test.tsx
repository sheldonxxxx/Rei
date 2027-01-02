import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import * as voiceCapture from "../lib/voiceCapture.ts";
import { spliceVoiceText } from "../stream/voiceTranscribe.ts";
import { Composer } from "./Composer.tsx";

class FakeVoiceSocket {
  static last: FakeVoiceSocket | null = null;
  readyState = 0;
  binaryType = "arraybuffer";
  sent: (string | ArrayBuffer)[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeVoiceSocket.last = this;
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  receive(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

const originalWs = globalThis.WebSocket;
const stopMicMock = vi.fn();

beforeEach(() => {
  FakeVoiceSocket.last = null;
  stopMicMock.mockReset();
  globalThis.WebSocket = FakeVoiceSocket as unknown as typeof WebSocket;
  vi.spyOn(voiceCapture, "startMicCapture").mockImplementation(async ({ onChunk, onLevel }) => {
    setTimeout(() => {
      onLevel(0.6);
      onChunk(new ArrayBuffer(3200));
    }, 0);
    return { stop: stopMicMock };
  });
});

afterEach(() => {
  globalThis.WebSocket = originalWs;
  vi.restoreAllMocks();
});

const minimalApi = {
  getVoiceSettings: vi.fn().mockResolvedValue({
    voiceModel: null,
    mode: "smart",
    language: "",
    vocabulary: [],
    autoSend: false,
    models: [],
  }),
};

describe("spliceVoiceText", () => {
  it("adds smart boundary spaces when appending inside or after existing text", () => {
    expect(spliceVoiceText("", 0, 0, "hello")).toBe("hello");
    expect(spliceVoiceText("Ask Rei", 7, 7, "about weather")).toBe(" about weather");
    expect(spliceVoiceText("Ask ", 4, 4, "about weather")).toBe("about weather");
    expect(spliceVoiceText("Start end", 5, 5, "middle")).toBe(" middle");
  });
});

describe("Composer voice dictation", () => {
  it("streams live preview while listening and appends final text on stop", async () => {
    render(<Composer onSend={vi.fn()} onStop={vi.fn()} running={false} api={minimalApi as never} />);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Existing draft" } });
    input.setSelectionRange(14, 14);

    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await waitFor(() => expect(FakeVoiceSocket.last).not.toBeNull());
    const ws = FakeVoiceSocket.last!;
    act(() => {
      ws.open();
      ws.receive({ type: "ready", provider: "gem", model: "gemini-transcribe-live-1", streaming: true, mode: "smart" });
      ws.receive({ type: "interim", text: "checking portfolio" });
    });

    expect(screen.getByLabelText("Live voice preview").textContent).toContain("checking portfolio");
    expect(screen.getByRole("button", { name: "Stop dictating" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop dictating" }));
    expect(stopMicMock).toHaveBeenCalledTimes(1);
    expect(ws.sent.some((item) => typeof item === "string" && item.includes('"type":"stop"'))).toBe(true);

    act(() => {
      ws.receive({ type: "final", text: "Checking portfolio.", durationMs: 2400 });
      ws.close(1000, "done");
    });

    await waitFor(() =>
      expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
        "Existing draft Checking portfolio.",
      ),
    );
  });

  it("cancels dictation without changing the existing draft", async () => {
    render(<Composer onSend={vi.fn()} onStop={vi.fn()} running={false} api={minimalApi as never} />);
    const input = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Keep me" } });

    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await waitFor(() => expect(FakeVoiceSocket.last).not.toBeNull());
    const ws = FakeVoiceSocket.last!;
    act(() => {
      ws.open();
      ws.receive({ type: "ready", provider: "gem", model: "gemini-transcribe-live-1", streaming: true, mode: "smart" });
      ws.receive({ type: "interim", text: "discard this" });
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" }));
    expect(stopMicMock).toHaveBeenCalled();
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Keep me");
  });

  it("offers Keep preview when an error interrupts dictation after interim text", async () => {
    render(<Composer onSend={vi.fn()} onStop={vi.fn()} running={false} api={minimalApi as never} />);
    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await waitFor(() => expect(FakeVoiceSocket.last).not.toBeNull());
    const ws = FakeVoiceSocket.last!;
    act(() => {
      ws.open();
      ws.receive({ type: "ready", provider: "gem", model: "gemini-transcribe-live-1", streaming: true, mode: "smart" });
      ws.receive({ type: "interim", text: "partial thought" });
      ws.receive({ type: "error", code: "provider_error", message: "Stream dropped.", retryable: true });
    });
    expect(await screen.findByText("Stream dropped.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep preview" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("partial thought"),
    );
  });

  it("shows a clear message when microphone access fails", async () => {
    vi.spyOn(voiceCapture, "startMicCapture").mockRejectedValueOnce(
      new voiceCapture.MicCaptureError(
        "insecure_context",
        "Voice input requires HTTPS or localhost so the browser can access your microphone.",
      ),
    );
    render(<Composer onSend={vi.fn()} onStop={vi.fn()} running={false} api={minimalApi as never} />);
    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByText(/requires HTTPS or localhost/)).toBeTruthy();
  });
});
