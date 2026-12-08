import { libraryHref, parseFileUri } from "../../lib/library.ts";
import { Icon } from "../Icon.tsx";
import { useSurfaceContext } from "./context.tsx";
import { hostOf, safeUrl, UiFrame } from "./shared.tsx";
import type { LinksProps } from "./types.ts";
import { UiImage } from "./UiImage.tsx";

/** Sources and link previews: title, site, two lines of description, an optional thumbnail. No favicon is fetched. */
export function LinksView({ props }: { props: LinksProps }) {
  const ctx = useSurfaceContext();
  return (
    <UiFrame kind="links" title={props.title}>
      <ul className="ui-rows ui-links">
        {props.links.map((l, i) => {
          const fileRef = parseFileUri(l.url);
          const href = fileRef ? undefined : safeUrl(l.url);
          return (
            <li key={i} className="ui-row">
              {l.image && <UiImage url={l.image} className="ui-thumb" />}
              <div className="ui-row-main">
                {fileRef ? (
                  ctx.openFile ? (
                    <button
                      type="button"
                      className="ui-link-title border-0 bg-transparent p-0 text-left"
                      onClick={() => ctx.openFile!(fileRef.fileId, fileRef.versionId)}
                    >
                      {l.title}
                      <Icon name="file" size={13} />
                    </button>
                  ) : (
                    <a className="ui-link-title" href={libraryHref(fileRef.fileId)}>
                      {l.title}
                      <Icon name="file" size={13} />
                    </a>
                  )
                ) : href ? (
                  <a className="ui-link-title" href={href} target="_blank" rel="noopener noreferrer nofollow">
                    {l.title}
                    <Icon name="external" size={13} />
                  </a>
                ) : (
                  <p className="ui-row-title">{l.title}</p>
                )}
                <p className="ui-site">{l.site || (fileRef ? "Library" : hostOf(l.url))}</p>
                {l.description && <p className="ui-desc">{l.description}</p>}
              </div>
            </li>
          );
        })}
      </ul>
    </UiFrame>
  );
}
