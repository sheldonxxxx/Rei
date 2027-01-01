/** Preview classification uses known extensions first; uploads often arrive as octet-stream. */
export type FilePreviewKind =
  "text" | "markdown" | "html" | "csv" | "tsv" | "image" | "pdf" | "audio" | "video" | "office" | "unsupported";
const extensions: Record<string, [FilePreviewKind, string]> = {};
const add = (names: string, kind: FilePreviewKind, type: string) => {
  for (const name of names.split(" ")) extensions[name] = [kind, type];
};
add(
  "txt log ini cfg conf env sh bash zsh py js jsx ts tsx css scss sql c h cpp hpp java go rs rb php swift toml yaml yml json jsonl xml tex diff patch eml",
  "text",
  "text/plain",
);
add("md markdown mdx", "markdown", "text/markdown");
add("html htm", "html", "text/html");
add("csv", "csv", "text/csv");
add("tsv", "tsv", "text/tab-separated-values");
for (const [ext, type] of Object.entries({
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  gif: "gif",
  webp: "webp",
  avif: "avif",
  bmp: "bmp",
  ico: "x-icon",
  svg: "svg+xml",
}))
  add(ext, "image", `image/${type}`);
add("pdf", "pdf", "application/pdf");
for (const [ext, type] of Object.entries({ mp3: "mpeg", wav: "wav", ogg: "ogg", m4a: "mp4", aac: "aac", flac: "flac" }))
  add(ext, "audio", `audio/${type}`);
for (const [ext, type] of Object.entries({ mp4: "mp4", webm: "webm", mov: "quicktime", ogv: "ogg", mkv: "x-matroska" }))
  add(ext, "video", `video/${type}`);
add(
  "doc docx dot dotx xls xlsx xlt xltx xlsm xltm xlsb ppt pptx pps ppsx pot potx odt ods odp rtf",
  "office",
  "application/pdf",
);
const officeTypes = new Set([
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/rtf",
  "text/rtf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
]);
export function filePreview(file: { name: string; mediaType: string }): {
  kind: FilePreviewKind;
  mediaType: string;
  extension: string;
} {
  const extension = file.name.toLowerCase().split(".").pop() ?? "";
  const known = extensions[extension];
  if (known) return { kind: known[0], mediaType: known[1], extension };
  const mediaType = file.mediaType.toLowerCase().split(";")[0]!.trim();
  const matched = Object.entries(extensions).find(([, [, type]]) => type === mediaType);
  if (matched) return { kind: matched[1][0], mediaType, extension: matched[0] };
  if (officeTypes.has(mediaType)) {
    const ext = mediaType.includes("opendocument.spreadsheet")
      ? "ods"
      : mediaType.includes("opendocument.presentation")
        ? "odp"
        : mediaType.includes("spreadsheet")
          ? "xlsx"
          : mediaType.includes("presentation")
            ? "pptx"
            : mediaType.includes("ms-excel")
              ? "xls"
              : mediaType.includes("ms-powerpoint")
                ? "ppt"
                : mediaType.includes("rtf")
                  ? "rtf"
                  : mediaType.includes("msword")
                    ? "doc"
                    : mediaType.includes("opendocument.text")
                      ? "odt"
                      : "docx";
    return { kind: "office", mediaType: "application/pdf", extension: ext };
  }
  return { kind: mediaType.startsWith("text/") ? "text" : "unsupported", mediaType: "text/plain", extension };
}

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  "text/html": "html",
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/css": "css",
  "text/javascript": "js",
  "application/javascript": "js",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/zip": "zip",
  "application/gzip": "gz",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/webm": "webm",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/ogg": "ogv",
  "video/x-matroska": "mkv",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
  "application/wasm": "wasm",
};

/** The extension of a filename in lower case, without its dot, or "". */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot >= name.length - 1) return "";
  const ext = name.slice(dot + 1);
  return /^[a-z0-9]{1,10}$/i.test(ext) && /[a-z]/i.test(ext) ? ext.toLowerCase() : "";
}

function extensionForMediaType(mediaType: string | undefined): string {
  const base = (mediaType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return Object.hasOwn(MEDIA_TYPE_EXTENSIONS, base) ? MEDIA_TYPE_EXTENSIONS[base]! : "";
}

/** Ensures a filename carries an extension, falling back to `fallbackName` and then `mediaType`. */
export function downloadFilename(name: string, mediaType?: string, fallbackName?: string): string {
  const trimmed = name.trim() || fallbackName?.trim() || "file";
  if (fileExtension(trimmed)) return trimmed;
  const ext = (fallbackName ? fileExtension(fallbackName.trim()) : "") || extensionForMediaType(mediaType);
  if (!ext) return trimmed;
  const stem = trimmed.replace(/\.+$/, "") || trimmed;
  const maxStem = Math.max(1, 240 - ext.length - 1);
  return `${stem.slice(0, maxStem).toWellFormed()}.${ext}`;
}
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

export const INLINE_IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const inlineImageTypes = new Set<string>(INLINE_IMAGE_MEDIA_TYPES);
const inlineTextKinds = new Set<FilePreviewKind>(["text", "markdown", "html", "csv", "tsv"]);
const inlineTextTypes = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

/**
 * Classifies an attachment when Sandbox is disabled: images, audio, video, and plain text files can be used without a
 * workspace. Returns null for opaque binaries (PDF, Office, archives, SVG).
 */
export function inlineAttachmentKind(file: {
  name: string;
  mediaType: string;
}): "image" | "audio" | "video" | "text" | null {
  const mediaType = file.mediaType.toLowerCase().split(";")[0]!.trim();
  if (mediaType === "audio/webm") return "audio";
  const preview = filePreview(file);
  if (preview.kind === "image") {
    return inlineImageTypes.has(preview.mediaType) ? "image" : null;
  }
  if (preview.kind === "audio") return "audio";
  if (preview.kind === "video") return "video";
  if (inlineTextKinds.has(preview.kind)) return "text";
  if (
    mediaType.startsWith("text/") ||
    inlineTextTypes.has(mediaType) ||
    mediaType.endsWith("+json") ||
    mediaType.endsWith("+xml")
  ) {
    return "text";
  }
  return null;
}
