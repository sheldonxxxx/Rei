// Intercepts window.showSaveFilePicker() on Rei-controlled pages: instead of the native Save As panel, it gives the
// page a real FileSystemFileHandle backed by an expiring Origin Private Storage Bucket and, when writable.close()
// finishes, streams the file through the page download binding into the Library (ticket 08). Without that binding
// (isolated unit tests) it falls back to an <a download> click. Inactive during human takeover
// (`__reiSaveFilePickerActive === false`).

interface SavePickerWindow extends Window {
  __reiSaveFilePickerInstalled?: boolean;
  __reiSaveFilePickerActive?: boolean;
  __reiDeliverDownload?: (source: Blob, meta: { name: string; mediaType?: string; url?: string }) => Promise<boolean>;
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: { description?: string; accept?: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle>;
}

interface SaveStorageBuckets {
  open(
    name: string,
    options: { expires: number },
  ): Promise<{ getDirectory(): Promise<FileSystemDirectoryHandle>; setExpires?(expires: number): Promise<void> }>;
  delete(name: string): Promise<void>;
}

// Serialized by Playwright and installed before site scripts can cache showSaveFilePicker.
export function installSaveFilePicker(): void {
  const page = window as SavePickerWindow;
  const nativeSave = page.showSaveFilePicker;
  if (!nativeSave || page.__reiSaveFilePickerInstalled) return;
  const storage = navigator as Navigator & { storageBuckets?: SaveStorageBuckets };
  const buckets = storage.storageBuckets;
  if (!buckets) return;
  try {
    // Match Chromium's restriction on native pickers in cross-origin frames.
    if (page.origin === "null" || page.top?.origin !== page.origin) return;
  } catch {
    return;
  }
  Object.defineProperty(page, "__reiSaveFilePickerInstalled", { value: true, configurable: true });

  const mimeFor = (options: Parameters<NonNullable<SavePickerWindow["showSaveFilePicker"]>>[0]): string => {
    const accept = options?.types?.[0]?.accept;
    if (!accept) return "";
    const keys = Object.keys(accept);
    const name = options?.suggestedName ?? "";
    const ext = name.includes(".") ? `.${name.split(".").pop()!.toLowerCase()}` : "";
    for (const key of keys) {
      if (ext && accept[key]?.some((value) => value.toLowerCase() === ext)) return key.toLowerCase();
    }
    return (keys[0] ?? "").toLowerCase();
  };

  page.showSaveFilePicker = async (options) => {
    if (page.__reiSaveFilePickerActive === false) return nativeSave.call(page, options);
    const rawName = String(options?.suggestedName ?? "")
      .replace(/[\\/]/g, "_")
      .trim();
    const name = rawName === "" || rawName === "." || rawName === ".." ? "download" : rawName.slice(0, 240);
    const bucketName = `rei-save-${crypto.randomUUID()}`;
    // The page may keep the handle and save through it again, so its file stays until the page goes or an hour passes
    // without a save.
    const expires = () => Date.now() + 60 * 60 * 1000;
    const bucket = await buckets.open(bucketName, { expires: expires() });
    page.addEventListener("pagehide", (event) => {
      if (!event.persisted) void buckets.delete(bucketName).catch(() => undefined);
    });
    try {
      const dir = await bucket.getDirectory();
      const handle = await dir.getFileHandle(name, { create: true });
      const createWritable = handle.createWritable.bind(handle);
      Object.defineProperty(handle, "createWritable", {
        value: async (writableOptions?: Parameters<FileSystemFileHandle["createWritable"]>[0]) => {
          await bucket.setExpires?.(expires()).catch(() => undefined);
          const real = await createWritable(writableOptions);
          let finishing: Promise<void> | undefined;
          const finish = async () => {
            const file = await handle.getFile();
            const type = mimeFor(options) || file.type || "application/octet-stream";
            if (page.__reiSaveFilePickerActive !== false && typeof page.__reiDeliverDownload === "function") {
              const delivered = await page.__reiDeliverDownload(file, { name, mediaType: type });
              if (delivered) return;
            }
            const buffer = await file.arrayBuffer();
            const blob = new Blob([buffer], { type });
            const url = URL.createObjectURL(blob);
            try {
              const anchor = document.createElement("a");
              anchor.href = url;
              anchor.download = name;
              anchor.style.display = "none";
              (document.body ?? document.documentElement).append(anchor);
              anchor.click();
              anchor.remove();
            } finally {
              setTimeout(() => URL.revokeObjectURL(url), 60_000);
            }
          };
          // A native WritableStream wrapper (not a Proxy around the FileSystemWritableFileStream) passes pipeTo's
          // brand check; its sink close/abort catches writable.close(), getWriter().close() and pipeTo() alike.
          const stream = new WritableStream({
            async write(chunk: Parameters<FileSystemWritableFileStream["write"]>[0]) {
              await real.write(chunk);
            },
            async close() {
              await real.close();
              finishing ??= finish();
              await finishing;
            },
            async abort(reason?: unknown) {
              await real.abort(reason);
            },
          });
          Object.defineProperties(stream, {
            write: {
              configurable: true,
              value: (data: Parameters<FileSystemWritableFileStream["write"]>[0]) => real.write(data),
            },
            seek: {
              configurable: true,
              value: (offset: number) => real.seek(offset),
            },
            truncate: {
              configurable: true,
              value: (size: number) => real.truncate(size),
            },
          });
          return stream as unknown as FileSystemWritableFileStream;
        },
      });
      return handle;
    } catch (error) {
      await buckets.delete(bucketName).catch(() => undefined);
      throw error;
    }
  };
}
