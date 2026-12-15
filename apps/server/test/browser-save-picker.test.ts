// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSaveFilePicker } from "../src/node/browser-save-picker.ts";

interface StoredFile {
  bytes: Uint8Array<ArrayBuffer>;
  name: string;
}

interface TestSavePickerWindow extends Window {
  __reiSaveFilePickerInstalled?: boolean;
  __reiSaveFilePickerActive?: boolean;
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: { accept?: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle>;
}

const page = window as unknown as TestSavePickerWindow;

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out as Uint8Array<ArrayBuffer>;
}

describe("installSaveFilePicker", () => {
  let stored: Map<string, StoredFile>;
  let deleted: string[];
  let opened: { name: string; expires: number }[];
  let clicked: { download: string; href: string }[];
  let objects: Blob[];
  const native = vi.fn(async () => ({ name: "native" }) as unknown as FileSystemFileHandle);

  beforeEach(() => {
    vi.useFakeTimers();
    delete page.__reiSaveFilePickerInstalled;
    delete page.__reiSaveFilePickerActive;
    stored = new Map();
    deleted = [];
    opened = [];
    clicked = [];
    objects = [];
    Object.defineProperty(window, "origin", { value: "https://app.example", configurable: true });
    Object.defineProperty(window, "showSaveFilePicker", { value: native, configurable: true, writable: true });
    Object.defineProperty(navigator, "storageBuckets", {
      configurable: true,
      value: {
        open: async (name: string, options: { expires: number }) => {
          opened.push({ name, expires: options.expires });
          return {
            getDirectory: async () => ({
              getFileHandle: async (filename: string) => {
                const key = `${name}/${filename}`;
                const entry: StoredFile = { bytes: new Uint8Array() as Uint8Array<ArrayBuffer>, name: filename };
                stored.set(key, entry);
                return {
                  name: filename,
                  getFile: async () => new File([entry.bytes], filename, { type: "application/octet-stream" }),
                  createWritable: async () => {
                    let pending: Uint8Array[] = [];
                    const write = async (data: Uint8Array) => {
                      pending.push(new Uint8Array(data));
                    };
                    const close = async () => {
                      entry.bytes = concat(pending);
                    };
                    const abort = async () => {
                      pending = [];
                    };
                    return {
                      write,
                      close,
                      abort,
                      getWriter: () => ({ write, close, abort }),
                    };
                  },
                };
              },
            }),
          };
        },
        delete: async (name: string) => {
          deleted.push(name);
        },
      },
    });
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn((blob: Blob) => {
        objects.push(blob);
        return "blob:rei-test";
      }),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ download: this.download, href: this.href });
    });
    native.mockClear();
    installSaveFilePicker();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns an OPFS-backed handle and synthesizes a download anchor with the inferred MIME on close", async () => {
    const handle = await page.showSaveFilePicker!({
      suggestedName: "report.pdf",
      types: [{ accept: { "application/pdf": [".pdf"] } }],
    });
    expect(handle.name).toBe("report.pdf");
    const writable = await handle.createWritable();
    await writable.write(new TextEncoder().encode("pdf data"));
    await writable.close();
    await vi.runAllTimersAsync();
    expect(clicked).toEqual([{ download: "report.pdf", href: "blob:rei-test" }]);
    expect(objects[0]!.type).toBe("application/pdf");
    expect(await objects[0]!.text()).toBe("pdf data");
    expect(deleted).toHaveLength(1);
    expect(opened[0]).toMatchObject({ name: expect.stringMatching(/^rei-save-/) });
    expect(native).not.toHaveBeenCalled();
  });

  it("does not download after abort and delegates to native when takeover disables the hook", async () => {
    const handle = await page.showSaveFilePicker!({ suggestedName: "draft.txt" });
    const writable = await handle.createWritable();
    await writable.write(new TextEncoder().encode("draft"));
    await writable.abort();
    expect(clicked).toEqual([]);
    expect(deleted).toHaveLength(1);
    page.__reiSaveFilePickerActive = false;
    expect(await page.showSaveFilePicker!({ suggestedName: "native.txt" })).toEqual({ name: "native" });
    expect(native).toHaveBeenCalledOnce();
  });

  it("finishes when the page closes the writable through getWriter()", async () => {
    const handle = await page.showSaveFilePicker!({ suggestedName: "writer.txt" });
    const writable = await handle.createWritable();
    const writer = writable.getWriter();
    await writer.write(new TextEncoder().encode("from writer"));
    await writer.close();
    await vi.runAllTimersAsync();
    expect(clicked).toEqual([{ download: "writer.txt", href: "blob:rei-test" }]);
    expect(await objects[0]!.text()).toBe("from writer");
    expect(deleted).toHaveLength(1);
  });

  it("finishes and does not download when a piped stream aborts through the writer", async () => {
    const handle = await page.showSaveFilePicker!({ suggestedName: "aborted.txt" });
    const writable = await handle.createWritable();
    const writer = writable.getWriter();
    await writer.abort("canceled");
    await vi.runAllTimersAsync();
    expect(clicked).toEqual([]);
    expect(deleted).toHaveLength(1);
  });
});
