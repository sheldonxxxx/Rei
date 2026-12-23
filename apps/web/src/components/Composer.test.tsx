import { DEFAULT_AGENT_CAPABILITIES } from "@rei/protocol";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@/test/render.tsx";
import { message } from "../test/fixtures.ts";
import { Composer, type ComposerHandle } from "./Composer.tsx";

const setup = (props: Partial<Parameters<typeof Composer>[0]> = {}) => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  render(<Composer onSend={onSend} onStop={onStop} running={false} {...props} />);
  return { onSend, onStop, input: screen.getByLabelText("Message") as HTMLTextAreaElement };
};

describe("Composer", () => {
  it("shows its focus once: on the box, and not as a second outline on the field", () => {
    const { input } = setup();
    expect(input.closest('[data-focus-ring="box"]')).toBeTruthy();
    expect(input.closest(".composer-box")!.className).toContain("has-[textarea:focus-visible]:ring-3");
  });

  it("disables Send while empty", () => {
    const { input } = setup();
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "   " } });
    expect(send.disabled).toBe(true);
    fireEvent.change(input, { target: { value: "hi" } });
    expect(send.disabled).toBe(false);
  });

  it("Enter sends and clears", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "hello there" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("hello there");
    expect(input.value).toBe("");
  });

  it("Shift+Enter does not send", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "line one" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("line one");
  });

  it("Enter on an empty composer does nothing", () => {
    const { input, onSend } = setup();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("ignores the Enter that confirms an IME composition", () => {
    const { input, onSend } = setup();
    fireEvent.change(input, { target: { value: "你好" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("shows Stop only while running, and it calls onStop", () => {
    const first = setup({ running: false });
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    cleanup();
    const onStop = vi.fn();
    render(<Composer onSend={first.onSend} onStop={onStop} running={true} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("warns about queued messages and restores a stopped draft with its attachments", () => {
    const draftRef = createRef<ComposerHandle>();
    const { onSend, input } = setup({ running: true, hasQueuedMessages: true, draftRef });
    const stop = screen.getByRole("button", { name: "Stop" });
    const warning = screen.getByText("Stop also cancels messages still waiting.");
    expect(stop.getAttribute("aria-describedby")).toBe(warning.id);

    const attachment = { id: "att-1", name: "notes.txt", size: 10, mediaType: "text/plain" };
    act(() => draftRef.current?.restoreDraft(message({ text: "queued text", attachments: [attachment] })));
    expect(input.value).toBe("queued text");
    expect(screen.getByText("notes.txt")).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("queued text", { attachments: [attachment] });
  });

  it("steers with Enter and queues with Command+Enter when steering is the default", () => {
    const { onSend, input } = setup({ running: true, whenBusy: "steer" });
    fireEvent.change(input, { target: { value: "use pnpm" } });
    expect(screen.getByText("Enter to steer · ⌘+Enter or Ctrl+Enter to queue")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenLastCalledWith("use pnpm");
    fireEvent.change(input, { target: { value: "then the tests" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenLastCalledWith("then the tests", undefined, undefined, { whenBusy: "queue" });
  });

  it("steers with Ctrl+Enter when queueing is the default", () => {
    const { onSend, input } = setup({ running: true, whenBusy: "queue" });
    fireEvent.change(input, { target: { value: "stop, wrong file" } });
    expect(screen.getByText("Enter to queue · ⌘+Enter or Ctrl+Enter to steer")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledWith("stop, wrong file", undefined, undefined, { whenBusy: "steer" });
  });

  it("sends normally with Command+Enter while idle", () => {
    const { onSend, input } = setup({ whenBusy: "queue" });
    fireEvent.change(input, { target: { value: "hello" } });
    expect(screen.queryByText(/Ctrl\+Enter/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledWith("hello");
  });

  it("keeps the draft on Option+Enter while a reply runs", () => {
    const { onSend, input } = setup({ running: true });
    fireEvent.change(input, { target: { value: "keep typing" } });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });
});

// Context and uploads use the same editor and send contract as plain text.
describe("composer context", () => {
  const api = (
    upload = vi.fn().mockResolvedValue({ id: "att1", name: "pasted.txt", size: 4001, mediaType: "text/plain" }),
  ) =>
    ({
      getConnectors: vi.fn().mockResolvedValue({
        connectors: [
          { id: "c1", name: "Notes", status: "connected" },
          { id: "c2", name: "Mail", status: "needs_auth" },
        ],
      }),
      uploadAttachment: upload,
    }) as unknown as import("../api/client.ts").Api;
  const session = (id: string, title: string) =>
    ({ id, title, agentId: "a1", origin: "user" }) as import("@rei/protocol").Session;
  const paste = (input: HTMLTextAreaElement, text: string, files: File[] = []) =>
    fireEvent.paste(input, { clipboardData: { getData: () => text, files } });

  it("only offers connectors enabled for the current agent", async () => {
    setup({ api: api(), sessionId: "current", allowedConnectorIds: ["c1"] });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    expect(await screen.findByRole("option", { name: /Notes/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Mail/ })).toBeNull();
  });

  it("opens from +, inserts a stable chat mention at the cursor, and sends its metadata", async () => {
    const { input, onSend } = setup({
      api: api(),
      sessionId: "current",
      sessions: [session("current", "Current"), session("s1", "Same"), session("s2", "Same")],
    });
    fireEvent.change(input, { target: { value: "Read " } });
    input.setSelectionRange(5, 5);
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    expect(screen.queryByRole("option", { name: /Current/ })).toBeNull();
    fireEvent.click(screen.getAllByRole("option", { name: /Same/ })[1]!);
    expect(input.value).toBe("Read @Same ");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("Read @Same ", {
      mentions: [{ kind: "chat", id: "s2", label: "Same", start: 5, end: 10 }],
    });
  });

  it("opens the Library picker from the attachment menu", async () => {
    const mock = { ...api(), listFiles: vi.fn().mockResolvedValue({ files: [] }) };
    setup({ api: mock, sessionId: "current" });
    expect(screen.queryByText("Choose from Library")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    fireEvent.click(screen.getByRole("option", { name: /Choose from Library/ }));
    expect(screen.getByRole("dialog", { name: "Choose library files" })).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(await screen.findByLabelText("Search saved files")).toBeTruthy();
  });

  it("offers only the five most recently updated other chats", async () => {
    const chats = [1, 6, 3, 7, 2, 5, 4].map((n) => ({ ...session(`s${n}`, `Chat ${n}`), updatedAt: n }));
    const { input } = setup({ api: api(), sessionId: "s7", sessions: chats });
    fireEvent.change(input, { target: { value: "@" } });
    const options = screen.getAllByRole("option");
    expect(
      options.filter((option) => option.textContent?.includes("Chat ")).map((option) => option.textContent),
    ).toEqual([6, 5, 4, 3, 2].map((n) => expect.stringContaining(`Chat ${n}`)));
    expect(screen.queryByRole("option", { name: /Chat 1/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Chat 7/ })).toBeNull();
    expect(await screen.findByRole("option", { name: /Notes/ })).toBeTruthy();
  });

  it("filters @ queries, keeps Enter for selection, and disables unavailable connectors", async () => {
    const { input, onSend } = setup({ api: api(), sessionId: "current" });
    fireEvent.change(input, { target: { value: "@No" } });
    await screen.findByRole("option", { name: /Notes/ });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("@Notes ");
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    expect((await screen.findByRole("option", { name: /Mail/ })).getAttribute("aria-disabled")).toBe("true");
  });

  it("sends an @ word that matches nothing instead of swallowing Enter", async () => {
    const { input, onSend } = setup({ api: api(), sessionId: "current" });
    const text = '// @options: {"timeout": 5}';
    fireEvent.change(input, { target: { value: text } });
    input.setSelectionRange(text.length, text.length);
    expect(await screen.findByText("No matching connectors, chats, pages or spaces.")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith(text);
  });

  it("converts a large paste without changing the draft and allows an attachment-only send", async () => {
    const mock = api();
    const { input, onSend } = setup({ api: mock, sessionId: "s1" });
    const text = " first\r\n" + "🦊".repeat(4001) + "\n last ";
    paste(input, text);
    expect(input.value).toBe("");
    await screen.findByRole("button", { name: "Insert as text" });
    expect(mock.uploadAttachment).toHaveBeenCalledTimes(1);
    const file = vi.mocked(mock.uploadAttachment).mock.calls[0]![1];
    expect(file.name).toMatch(/^pasted-text-\d{8}-\d{6}\.txt$/);
    expect(await file.text()).toBe(text);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("", { attachments: [expect.objectContaining({ id: "att1" })] });
  });

  it("leaves exactly 4000 Unicode characters inline", () => {
    const mock = api();
    const { input } = setup({ api: mock, sessionId: "s1" });
    paste(input, "🦊".repeat(4000));
    expect(input.value).toBe("🦊".repeat(4000));
    expect(mock.uploadAttachment).not.toHaveBeenCalled();
  });

  it("retains failed large pastes and recovers their exact content through Insert as text", async () => {
    const mock = api(vi.fn().mockRejectedValue(new Error("Offline")));
    const { input } = setup({ api: mock, sessionId: "s1" });
    fireEvent.change(input, { target: { value: "Keep this" } });
    input.setSelectionRange(9, 9);
    fireEvent.select(input);
    const text = "\n " + "x".repeat(4001) + "\r\n ";
    paste(input, text);
    expect(input.value).toBe("Keep this");
    await screen.findByRole("button", { name: "Retry upload" });
    expect((screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Insert as text" }));
    // Native textarea normalizes CRLF to LF; the generated file preserves the original clipboard bytes.
    expect(input.value).toBe(("Keep this" + text).replace(/\r\n/g, "\n"));
    expect(screen.queryByRole("list", { name: "Attachments" })).toBeNull();
  });

  it("prefers clipboard files over their accompanying large text", async () => {
    const mock = api();
    const { input } = setup({ api: mock, sessionId: "s1" });
    const file = new File(["photo"], "photo.png", { type: "image/png" });
    paste(input, "x".repeat(5000), [file]);
    await screen.findByRole("button", { name: "Remove photo.png" });
    expect(mock.uploadAttachment).toHaveBeenCalledWith("s1", file);
    expect(mock.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("removes an inline mention atomically with Backspace", async () => {
    const { input, onSend } = setup({ api: api(), sessionId: "current", sessions: [session("s1", "Other")] });
    fireEvent.change(input, { target: { value: "@Other" } });
    fireEvent.click(screen.getByRole("option", { name: /Other/ }));
    input.setSelectionRange(6, 6);
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(input.value).toBe(" ");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });
});

it("consumes the @ query when choosing Upload attachment", () => {
  const mock = {
    getConnectors: vi.fn().mockResolvedValue({ connectors: [] }),
    uploadAttachment: vi.fn(),
  } as unknown as import("../api/client.ts").Api;
  const { input } = setup({ api: mock, sessionId: "s1" });
  fireEvent.change(input, { target: { value: "Read @upload" } });
  fireEvent.click(screen.getByRole("option", { name: /Upload attachment/ }));
  expect(input.value).toBe("Read ");
});

describe("composer agent capabilities", () => {
  const mockApi = (extra: Partial<import("../api/client.ts").Api> = {}) =>
    ({
      getConnectors: vi.fn().mockResolvedValue({ connectors: [] }),
      uploadAttachment: vi.fn().mockResolvedValue({ id: "att1", name: "notes.txt", size: 5, mediaType: "text/plain" }),
      knowledgeTree: vi.fn().mockResolvedValue({
        pages: [{ id: "p1", title: "Project Plan", description: "Main plan" }],
      }),
      ...extra,
    }) as unknown as import("../api/client.ts").Api;
  const sess = (id: string, title: string, agentId: string) =>
    ({ id, title, agentId, origin: "user", updatedAt: 10 }) as import("@rei/protocol").Session;

  it("hides Knowledge pages and skips knowledgeTree when knowledge is off", async () => {
    const api = mockApi();
    setup({
      api,
      sessionId: "current",
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, knowledge: "off" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    await screen.findByRole("option", { name: /Upload attachment/ });
    expect(api.knowledgeTree).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: /Project Plan/ })).toBeNull();
  });

  it("hides or scopes @chat mentions according to chatHistory capability", async () => {
    const sessions = [sess("current", "Current", "a1"), sess("s1", "Own Chat", "a1"), sess("s2", "Other Chat", "a2")];
    setup({
      api: mockApi(),
      sessionId: "current",
      agentId: "a1",
      sessions,
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, chatHistory: "own" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    expect(await screen.findByRole("option", { name: /Own Chat/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Other Chat/ })).toBeNull();

    cleanup();
    setup({
      api: mockApi(),
      sessionId: "current",
      agentId: "a1",
      sessions,
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, chatHistory: "off" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    await screen.findByRole("option", { name: /Upload attachment/ });
    expect(screen.queryByRole("option", { name: /Own Chat/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Other Chat/ })).toBeNull();
  });

  it("hides Library picker when library is off", async () => {
    setup({
      api: mockApi(),
      sessionId: "current",
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, library: "off" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    await screen.findByRole("option", { name: /Upload attachment/ });
    expect(screen.queryByRole("option", { name: /Choose from Library/ })).toBeNull();
  });

  it("restricts file uploads to text and images when sandbox is disabled", async () => {
    const api = mockApi();
    setup({
      api,
      sessionId: "current",
      capabilities: { ...DEFAULT_AGENT_CAPABILITIES, sandbox: false },
    });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput.getAttribute("accept")).toContain("image/png");

    const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdf] } });
    expect(api.uploadAttachment).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Only text, image, audio and video files can be attached");

    const txt = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(fileInput, { target: { files: [txt] } });
    expect(api.uploadAttachment).toHaveBeenCalledWith("current", txt);
  });

  it("restricts @page mentions to allowed Knowledge folders and their descendants", async () => {
    const api = mockApi({
      knowledgeTree: vi.fn().mockResolvedValue({
        pages: [
          { id: "p_root", parentId: null, title: "AlphaFolder", description: "Allowed root" },
          { id: "p_child", parentId: "p_root", title: "BetaSpec", description: "In scope" },
          { id: "p_other", parentId: null, title: "SecretPersonal", description: "Out of scope" },
        ],
      }),
    });
    setup({
      api,
      sessionId: "current",
      allowedKnowledgePageIds: ["p_root"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    expect(await screen.findByRole("option", { name: /BetaSpec/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /AlphaFolder/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /SecretPersonal/ })).toBeNull();
  });

  it("includes accessible Spaces in @ mentions and filters by allowedSpaceIds", async () => {
    const api = mockApi({
      listSpaces: vi.fn().mockResolvedValue({
        spaces: [
          { id: "spc_1", title: "Kyoto Trip", description: "Hotels and trains" },
          { id: "spc_secret", title: "Private Tax", description: "Hidden" },
        ],
        trashedCount: 0,
      }),
    });
    const { input, onSend } = setup({
      api,
      sessionId: "current",
      allowedSpaceIds: ["spc_1"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Add attachments and context" }));
    const opt = await screen.findByRole("option", { name: /Kyoto Trip/ });
    expect(screen.queryByRole("option", { name: /Private Tax/ })).toBeNull();
    fireEvent.click(opt);
    fireEvent.change(input, { target: { value: "@Kyoto Trip check dates" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("@Kyoto Trip check dates", {
      mentions: [{ kind: "space", id: "spc_1", label: "Kyoto Trip", start: 0, end: 11 }],
    });
  });

  it("shows, replaces, clears with Escape/close, restores, and sends a replyTo reference", () => {
    const draftRef = createRef<ComposerHandle>();
    const { input, onSend } = setup({ draftRef, agentName: "Dot" });
    act(() =>
      draftRef.current?.setReplyTo({
        messageId: "a1",
        role: "assistant",
        preview: "First answer",
      }),
    );
    expect(screen.getByText("Replying to Dot")).toBeTruthy();
    expect(screen.getByText("First answer")).toBeTruthy();
    expect(document.activeElement).toBe(input);

    // Selecting another message replaces the single reference.
    act(() =>
      draftRef.current?.setReplyTo({
        messageId: "u1",
        role: "user",
        preview: "My own earlier question",
      }),
    );
    expect(screen.getByText("Replying to You")).toBeTruthy();
    expect(screen.queryByText("First answer")).toBeNull();

    // Escape clears the active reply reference without touching typed text.
    fireEvent.change(input, { target: { value: "Follow-up" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByText("Replying to You")).toBeNull();
    expect(input.value).toBe("Follow-up");

    // Sending includes replyTo and clears the banner.
    const ref = { messageId: "a2", role: "assistant" as const, preview: "Second answer" };
    act(() => draftRef.current?.setReplyTo(ref));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("Follow-up", { replyTo: ref });
    expect(screen.queryByText("Replying to Dot")).toBeNull();

    // Dismiss button clears it too, and restoreDraft preserves replyTo.
    act(() =>
      draftRef.current?.restoreDraft(
        message({ text: "Cancelled reply", replyTo: { messageId: "a3", role: "assistant", preview: "Third answer" } }),
      ),
    );
    expect(screen.getByText("Third answer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByText("Third answer")).toBeNull();
  });
});
