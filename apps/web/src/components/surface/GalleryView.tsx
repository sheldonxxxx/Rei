import { useEffect, useState } from "react";
import { libraryHref, parseFileUri } from "../../lib/library.ts";
import { Icon } from "../Icon.tsx";
import { IconButton } from "../IconButton.tsx";
import { Modal } from "../Modal.tsx";
import { useSurfaceContext } from "./context.tsx";
import { ExternalLink, UiFrame } from "./shared.tsx";
import type { GalleryProps } from "./types.ts";
import { UiImage } from "./UiImage.tsx";

export function GalleryView({ props }: { props: GalleryProps }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <UiFrame kind="gallery" title={props.title}>
      <ul className="ui-grid-imgs">
        {props.images.map((im, i) => (
          <li key={i}>
            <figure className="ui-figure">
              <UiImage
                url={im.url}
                alt={im.caption ?? `Image ${i + 1}`}
                className="ui-tile-img"
                onOpen={() => setOpen(i)}
              />
              {im.caption && <figcaption>{im.caption}</figcaption>}
            </figure>
          </li>
        ))}
      </ul>
      {open !== null && <Lightbox images={props.images} index={open} onMove={setOpen} onClose={() => setOpen(null)} />}
    </UiFrame>
  );
}

function Lightbox({
  images,
  index,
  onMove,
  onClose,
}: {
  images: GalleryProps["images"];
  index: number;
  onMove: (i: number) => void;
  onClose: () => void;
}) {
  const ctx = useSurfaceContext();
  const im = images[index]!;
  const fileRef = parseFileUri(im.link);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") onMove((index + 1) % images.length);
      else if (e.key === "ArrowLeft") onMove((index - 1 + images.length) % images.length);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [index, images.length, onMove]);
  return (
    <Modal
      variant="viewer"
      title={`Image ${index + 1} of ${images.length}`}
      closeLabel="Close image"
      className="lightbox"
      bodyClassName="gap-3 p-4"
      onClose={onClose}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        if (e.target instanceof HTMLElement) e.target.focus();
      }}
    >
      <div className="lightbox-stage flex min-h-0 flex-1 items-center gap-1.5">
        {images.length > 1 && (
          <IconButton
            icon="back"
            label="Previous image"
            tooltip="Previous"
            tipSide="bottom"
            size="icon"
            className="lightbox-nav shrink-0 max-md:size-8"
            onClick={() => onMove((index - 1 + images.length) % images.length)}
          />
        )}
        <UiImage key={im.url} url={im.url} alt={im.caption ?? `Image ${index + 1}`} className="lightbox-img" />
        {images.length > 1 && (
          <IconButton
            icon="forward"
            label="Next image"
            tooltip="Next"
            tipSide="bottom"
            size="icon"
            className="lightbox-nav shrink-0 max-md:size-8"
            onClick={() => onMove((index + 1) % images.length)}
          />
        )}
      </div>
      {(im.caption || im.link) && (
        <p className="lightbox-caption m-0 text-center text-sm">
          {im.caption}
          {fileRef ? (
            <>
              {" "}
              {ctx.openFile ? (
                <button
                  type="button"
                  className="card-link border-0 bg-transparent p-0"
                  onClick={() => ctx.openFile!(fileRef.fileId, fileRef.versionId)}
                >
                  Open in Library
                  <Icon name="file" size="sm" />
                </button>
              ) : (
                <a className="card-link" href={libraryHref(fileRef.fileId)}>
                  Open in Library
                  <Icon name="file" size="sm" />
                </a>
              )}
            </>
          ) : (
            im.link && (
              <>
                {" "}
                <ExternalLink href={im.link}>
                  Open source
                  <Icon name="external" size="sm" />
                </ExternalLink>
              </>
            )
          )}
        </p>
      )}
    </Modal>
  );
}
