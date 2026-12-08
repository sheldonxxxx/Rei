import { useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { libraryFileContentUrl, parseFileUri } from "../../lib/library.ts";
import { Icon } from "../Icon.tsx";
import { Tip } from "../Tip.tsx";

interface Props {
  url: string;
  alt?: string;
  className?: string;
  /** Makes the picture a button (a gallery's thumbnails open the lightbox). */
  onOpen?: () => void;
  openLabel?: string;
}

/** Resolves `https://` URLs directly or `file:<fileId>[@<versionId>]` Library URIs to same-origin inline thumbnails. */
export function resolveImageSrc(url: string): string | null {
  if (/^https:\/\//i.test(url)) return url;
  const ref = parseFileUri(url);
  if (ref) return libraryFileContentUrl(ref.fileId, ref.versionId, { thumbnail: true });
  return null;
}

/** Whether an image URL is safe and renderable (`https://` or Library `file:<id>[@<ver>]`). */
export const isShowableImage = (url: string) => resolveImageSrc(url) !== null;

/**
 * An image a component shows: a plain <img> loaded from https:// or a same-origin Library file thumbnail, lazily,
 * without a referrer. Other addresses, or ones that fail to load, show a neutral box instead.
 */
export function UiImage({ url, alt = "", className = "", onOpen, openLabel }: Props) {
  const src = resolveImageSrc(url);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (src) setFailed(false);
  }, [src]);
  if (failed || !src) {
    return (
      <div className={`ui-img ${className}`} data-state="error">
        <div
          className="ui-img-broken"
          role="img"
          aria-label={alt ? `Image not available: ${alt}` : "Image not available"}
        >
          <Icon name="image" size="lg" />
        </div>
      </div>
    );
  }
  const img = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
  return (
    <div className={`ui-img ${className}`} data-state="ok">
      {onOpen ? (
        <Tip label={openLabel ?? (alt ? `Open image: ${alt}` : "Open image")}>
          <Button
            variant="ghost"
            type="button"
            className="ui-img-btn block h-full w-full min-h-0 rounded-none border-0 bg-transparent p-0 hover:bg-transparent"
            aria-label={openLabel ?? (alt ? `Open image: ${alt}` : "Open image")}
            onClick={onOpen}
          >
            {img}
          </Button>
        </Tip>
      ) : (
        img
      )}
    </div>
  );
}
