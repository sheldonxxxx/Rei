import type { KnowledgePageDetail } from "@rei/protocol";
import { useEffect, useMemo, useState } from "react";
import { knowledgeHref, navigate } from "../../lib/route.ts";
import { Icon } from "../Icon.tsx";
import { Markdown } from "../Markdown.tsx";
import { useSurfaceContext } from "./context.tsx";
import { UiFrame } from "./shared.tsx";
import type { PageEmbedProps } from "./types.ts";

function extractSection(body: string, section: string | undefined, maxLines: number): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  if (!section?.trim()) return lines.slice(0, maxLines).join("\n");
  const target = section.trim().toLocaleLowerCase();
  let start = -1;
  let headingLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]!);
    if (!m) continue;
    const headingText = m[2]!.trim().toLocaleLowerCase();
    if (headingText === target || headingText.includes(target)) {
      start = i;
      headingLevel = m[1]!.length;
      break;
    }
  }
  if (start === -1) return lines.slice(0, maxLines).join("\n");
  const out: string[] = [lines[start]!];
  for (let i = start + 1; i < lines.length && out.length < maxLines; i++) {
    const m = /^(#{1,6})\s+/.exec(lines[i]!);
    if (m && m[1]!.length <= headingLevel) break;
    out.push(lines[i]!);
  }
  return out.join("\n");
}

/** Read-only live embed of a Knowledge page (or named section) inside a Space or Surface. */
export function PageEmbedView({ props }: { props: PageEmbedProps }) {
  const ctx = useSurfaceContext();
  const [page, setPage] = useState<KnowledgePageDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const loader = ctx.loadKnowledgePage;
    if (!loader || !props.pageId) {
      setPage(null);
      setError(null);
      setLoading(false);
      return;
    }
    let alive = true;
    // The page on screen stays while it is read again.
    setPage((shown) => (shown?.page.id === props.pageId ? shown : null));
    setLoading(true);
    setError(null);
    void loader(props.pageId)
      .then((detail) => {
        if (!alive) return;
        setPage(detail);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setPage(null);
        setError("Knowledge page unavailable.");
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [ctx.loadKnowledgePage, props.pageId]);

  const snippet = useMemo(() => {
    if (!page) return "";
    return extractSection(page.body, props.section, props.maxLines ?? 14);
  }, [page, props.section, props.maxLines]);

  const href = knowledgeHref(props.pageId);

  return (
    <UiFrame kind="page-embed" title={page?.page.title ?? props.section ?? undefined}>
      <div className="srf-page-embed">
        <div className="srf-page-embed-head">
          <a
            href={href}
            className="srf-page-embed-link"
            onClick={(ev) => {
              ev.preventDefault();
              navigate(href);
            }}
          >
            <Icon name="knowledge" size="sm" />
            <span>{page ? page.page.title : props.pageId}</span>
            {props.section ? <span className="text-muted-foreground">· {props.section}</span> : null}
          </a>
        </div>
        {loading && !page ? (
          <p className="srf-caption">Loading page…</p>
        ) : error ? (
          <p className="srf-caption">{error}</p>
        ) : page ? (
          <div className="srf-page-embed-body">
            <Markdown text={snippet} />
          </div>
        ) : (
          <p className="srf-caption">Open in Knowledge to view full page.</p>
        )}
      </div>
    </UiFrame>
  );
}
