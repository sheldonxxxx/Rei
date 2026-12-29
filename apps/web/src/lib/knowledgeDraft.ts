import type { KnowledgePageDetail } from "@rei/protocol";
import { serializeKnowledgeSource } from "@rei/protocol/knowledge-source";

export interface KnowledgeDraft {
  title: string;
  description: string;
  tags: string[];
  body: string;
  base: number;
  sourceMarkdown?: string;
}

const DRAFT_PREFIX = "rei:knowledge-draft:";

function isValidDraft(value: unknown): value is KnowledgeDraft {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (
    typeof d.title === "string" &&
    typeof d.description === "string" &&
    typeof d.body === "string" &&
    typeof d.base === "number" &&
    Number.isFinite(d.base) &&
    Array.isArray(d.tags) &&
    d.tags.every((t) => typeof t === "string") &&
    (d.sourceMarkdown === undefined || typeof d.sourceMarkdown === "string")
  );
}

export function loadKnowledgeDraft(pageId: string): KnowledgeDraft | null {
  try {
    const raw = sessionStorage.getItem(`${DRAFT_PREFIX}${pageId}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidDraft(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveKnowledgeDraft(pageId: string, draft: KnowledgeDraft | null): void {
  try {
    const key = `${DRAFT_PREFIX}${pageId}`;
    if (draft === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Ignore storage quota or unavailability errors; in-memory editing continues.
  }
}

export function clearKnowledgeDraft(pageId: string): void {
  saveKnowledgeDraft(pageId, null);
}

export function isKnowledgeDraftDirty(draft: KnowledgeDraft, page: KnowledgePageDetail): boolean {
  if (draft.sourceMarkdown !== undefined) {
    return draft.sourceMarkdown !== serializeKnowledgeSource(page.page, page.body);
  }
  return (
    draft.title !== page.page.title ||
    draft.description !== page.page.description ||
    draft.body !== page.body ||
    JSON.stringify(draft.tags) !== JSON.stringify(page.page.metadata.tags)
  );
}
