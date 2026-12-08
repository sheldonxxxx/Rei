import type { Attachment, FileReference, LibraryFile, LibraryVersion } from "@rei/protocol";

export const FILE_URI_RE = /^file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?$/;

export function parseFileUri(url: string | undefined): { fileId: string; versionId: string | null } | null {
  if (!url) return null;
  const match = FILE_URI_RE.exec(url.trim());
  if (!match) return null;
  return { fileId: match[1]!, versionId: match[2] ?? null };
}

export function libraryFileContentUrl(
  fileId: string,
  versionId?: string | null,
  opts?: { thumbnail?: boolean },
): string {
  const base = versionId
    ? `/api/files/${encodeURIComponent(fileId)}/versions/${encodeURIComponent(versionId)}/content`
    : `/api/files/${encodeURIComponent(fileId)}/content`;
  return opts?.thumbnail ? `${base}?thumbnail=1` : base;
}

export const fileContentUrl = (ref: FileReference) =>
  `/api/files/${encodeURIComponent(ref.fileId)}/versions/${encodeURIComponent(ref.versionId)}/content`;
export const libraryHref = (id?: string) => `/library${id ? `/${encodeURIComponent(id)}` : ""}`;
export const versionAttachment = (version: LibraryVersion): Attachment => ({
  id: version.attachmentId,
  name: version.name,
  mediaType: version.mediaType,
  size: version.size,
  fileId: version.fileId,
  versionId: version.versionId,
});
export const libraryAttachment = (file: LibraryFile) => ({ ...versionAttachment(file.current), name: file.name });
export const fileBytes = (size: number) =>
  size < 1024
    ? `${size} B`
    : size < 1024 * 1024
      ? `${(size / 1024).toFixed(1)} KiB`
      : size < 1024 * 1024 * 1024
        ? `${(size / 1024 / 1024).toFixed(1)} MiB`
        : `${(size / 1024 / 1024 / 1024).toFixed(2)} GiB`;
