import type { KnowledgePageDetail } from "@rei/protocol";
import { findSlug } from "@rei/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { Api } from "../api/client.ts";
import { ApiError, describeError } from "../api/client.ts";
import { parseMarkdown } from "../lib/markdown.ts";
import { knowledgeHref } from "../lib/route.ts";
import { scrollSectionIntoView } from "../lib/sectionScroll.ts";
import type { KnowledgeQuickViewTarget } from "../lib/sidePanels.ts";
import { Icon } from "./Icon.tsx";
import { InlineAlert } from "./InlineAlert.tsx";
import { Markdown, type MarkdownRefs, sectionElementId } from "./Markdown.tsx";
import { FULL_SHEET, PANEL_HEAD, PANEL_TITLE, SHEET_SCRIM, SIDE_PANEL } from "./panelStyles.ts";
import { Tip } from "./Tip.tsx";

interface Props {
  id: string;
  api: Api;
  target: KnowledgeQuickViewTarget;
  /** Rises whenever any Knowledge page changes on the server, so the open view stays current. */
  rev?: number | undefined;
  /** True while playing the wide-screen close transition in lockstep with the sidebar returning. */
  closing?: boolean | undefined;
  onOpenPage: (pageId: string, anchor: string | null) => void;
  onClose: () => void;
  onCloseEnd?: (() => void) | undefined;
}

const CLOSE_FAILSAFE_MS = 280;

/**
 * Minimal quick-view side panel for a Knowledge page opened from a chat reply. Beside the chat on wide screens,
 * a full-screen sheet on phones.
 */
export function KnowledgeQuickView({ id, api, target, rev, closing = false, onOpenPage, onClose, onCloseEnd }: Props) {
  const [detail, setDetail] = useState<KnowledgePageDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState("");
  const closeBtn = useRef<HTMLButtonElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const lastScrolledNonce = useRef<number | null>(null);
  const closeEnded = useRef(false);
  const closeEndCb = useRef(onCloseEnd);
  closeEndCb.current = onCloseEnd;

  useEffect(() => {
    if (!closing) closeBtn.current?.focus({ preventScroll: true });
  }, [closing]);

  useEffect(() => {
    if (!closing) {
      closeEnded.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      if (closeEnded.current) return;
      closeEnded.current = true;
      closeEndCb.current?.();
    }, CLOSE_FAILSAFE_MS);
    return () => window.clearTimeout(timer);
  }, [closing]);

  const finishClose = () => {
    if (!closing || closeEnded.current) return;
    closeEnded.current = true;
    closeEndCb.current?.();
  };

  useEffect(() => {
    void rev;
    let cancelled = false;
    setMissing(false);
    setError("");
    api.getKnowledgePage(target.pageId).then(
      (d) => {
        if (!cancelled) setDetail(d);
      },
      (e) => {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 404) setMissing(true);
        else setError(describeError(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, target.pageId, rev]);

  const shownDetail = detail?.page.id === target.pageId ? detail : null;

  useEffect(() => {
    if (!shownDetail || closing || lastScrolledNonce.current === target.nonce) return;
    lastScrolledNonce.current = target.nonce;
    const scroller = scrollRef.current;
    if (target.anchor) {
      const slugs = parseMarkdown(shownDetail.body).flatMap((b) => (b.t === "h" && b.slug ? [b.slug] : []));
      const at = findSlug(slugs, target.anchor);
      const heading = at >= 0 ? document.getElementById(sectionElementId(slugs[at]!)) : null;
      if (heading && articleRef.current?.contains(heading)) {
        // Only this panel's body scrolls: scrollIntoView would also move the app shell and hide both headers.
        scrollSectionIntoView(scroller, heading);
        return;
      }
    }
    if (scroller) scroller.scrollTop = 0;
  }, [shownDetail, closing, target.nonce, target.anchor]);

  const refs: MarkdownRefs = useMemo(
    () => ({
      file: (fileId, versionId) => shownDetail?.files.find((f) => f.fileId === fileId && f.versionId === versionId),
      openPage: onOpenPage,
    }),
    [shownDetail, onOpenPage],
  );

  const openHref = missing
    ? knowledgeHref()
    : `${knowledgeHref(target.pageId)}${target.anchor ? `#${encodeURIComponent(target.anchor)}` : ""}`;

  return (
    <>
      {!closing && <div className={SHEET_SCRIM} aria-hidden="true" onClick={onClose} />}
      <aside
        id={id}
        className={cn(
          "knowledge-panel",
          SIDE_PANEL,
          FULL_SHEET,
          "border-l-[length:var(--knowledge-panel-border,0px)] max-md:pb-[var(--safe-b)]",
        )}
        aria-labelledby={`${id}-h`}
        aria-hidden={closing || undefined}
        data-closing={closing ? "true" : undefined}
        inert={closing}
        onKeyDown={(e) => e.key === "Escape" && !closing && onClose()}
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === "width") finishClose();
        }}
      >
        <div className="knowledge-panel-inner flex min-h-0 flex-1 flex-col">
          <header
            className={cn(
              PANEL_HEAD,
              "justify-start gap-1.5 border-b border-sidebar-border px-4 md:min-h-16 md:pt-[calc(0.5rem+var(--safe-t))] max-md:[&_a]:min-h-11 max-md:[&_button]:size-11",
            )}
          >
            <h3 id={`${id}-h`} className={cn(PANEL_TITLE, "flex-1 truncate text-base tracking-tight")}>
              Knowledge
            </h3>
            <Button asChild variant="ghost" size="sm" className="shrink-0 text-muted-foreground">
              <a href={openHref} className="no-underline">
                Open in Knowledge
                <Icon name="external" />
              </a>
            </Button>
            <Tip label="Close">
              <Button
                ref={closeBtn}
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label="Close quick view"
                onClick={onClose}
              >
                <Icon name="close" />
              </Button>
            </Tip>
          </header>
          <div
            ref={scrollRef}
            className="knowledge-panel-body min-h-0 flex-1 overflow-y-auto px-5 py-4 [scrollbar-width:thin] max-md:px-4"
          >
            {missing ? (
              <p className="m-0 text-sm text-muted-foreground">
                This page doesn&apos;t exist any more. It may have been moved to Trash.
              </p>
            ) : error ? (
              <InlineAlert>{error}</InlineAlert>
            ) : !shownDetail ? (
              <p className="m-0 text-sm text-muted-foreground" role="status">
                Loading…
              </p>
            ) : (
              <article ref={articleRef} className="flex flex-col gap-3">
                <h4 className="m-0 text-2xl font-semibold leading-tight tracking-tight [overflow-wrap:anywhere]">
                  {shownDetail.page.title}
                </h4>
                {shownDetail.page.description && (
                  <p className="m-0 text-sm text-muted-foreground">{shownDetail.page.description}</p>
                )}
                {shownDetail.page.metadata.tags.length > 0 && (
                  <section aria-label="Page tags" className="flex flex-wrap gap-1.5">
                    {shownDetail.page.metadata.tags.map((tag) => (
                      <Badge
                        key={tag}
                        variant="secondary"
                        className="max-w-full whitespace-normal [overflow-wrap:anywhere]"
                      >
                        {tag}
                      </Badge>
                    ))}
                  </section>
                )}
                {shownDetail.body.trim() ? (
                  <Markdown
                    text={shownDetail.body}
                    refs={refs}
                    headingShift={2}
                    sectionsOf={shownDetail.page.id}
                    sectionLinks={false}
                  />
                ) : (
                  <p className="m-0 text-sm text-muted-foreground">This page is empty.</p>
                )}
              </article>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
