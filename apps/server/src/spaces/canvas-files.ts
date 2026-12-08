import { filePreview, type SpaceDetail } from "@rei/protocol";
import type { LibraryService } from "../library/service.ts";
import { extractCanvasFileRefs } from "./canvas.ts";

const RASTER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export interface PreloadedCanvasFiles {
  preloadedFiles: Record<string, string>;
  missingFiles: string[];
}

/**
 * Resolves `file:<fileId>[@<versionId>]` Library image references found in Canvas HTML / `dataModel`
 * into bounded `data:` URLs for isolated headless `space_preview` renders and offline HTML exports.
 */
export async function preloadCanvasLibraryImages(
  library: LibraryService | undefined,
  detail: SpaceDetail,
): Promise<PreloadedCanvasFiles> {
  const preloadedFiles: Record<string, string> = {};
  const missingFiles: string[] = [];
  if (detail.space.viewKind !== "canvas" || !library) {
    return { preloadedFiles, missingFiles };
  }
  const refs = extractCanvasFileRefs(detail.canvasHtml, detail.dataModel);
  let totalBytes = 0;

  for (const ref of refs) {
    try {
      const fileRow = library.row(ref.fileId, false);
      const attachment = library.resolve(
        { fileId: fileRow.id, versionId: ref.versionId ?? fileRow.current_version },
        false,
      );
      const imageType = filePreview(attachment).mediaType;
      if (!RASTER_IMAGE_TYPES.has(imageType)) continue;
      if (attachment.size > MAX_SINGLE_FILE_BYTES || totalBytes + attachment.size > MAX_TOTAL_BYTES) continue;
      const attRow = library.attachments.row(attachment.id);
      if (!attRow) {
        missingFiles.push(ref.raw);
        continue;
      }
      const bytes = await library.attachments.bytes(attRow, MAX_SINGLE_FILE_BYTES);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) break;
      preloadedFiles[ref.raw] = `data:${imageType};base64,${bytesToBase64(bytes)}`;
    } catch {
      missingFiles.push(ref.raw);
    }
  }
  return { preloadedFiles, missingFiles };
}
