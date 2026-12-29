import type { KnowledgePageDetail } from "@rei/protocol";
import { serializeKnowledgeSource } from "@rei/protocol/knowledge-source";
import { describe, expect, it } from "vitest";
import {
  clearKnowledgeDraft,
  isKnowledgeDraftDirty,
  type KnowledgeDraft,
  loadKnowledgeDraft,
  saveKnowledgeDraft,
} from "./knowledgeDraft.ts";

const actor = { kind: "user" as const, id: "u1", name: "Owner" };
const page: KnowledgePageDetail = {
  page: {
    metadata: { tags: ["notes"] },
    id: "p1",
    parentId: null,
    title: "Plan",
    description: "Weekly",
    revision: 3,
    locked: false,
    pinned: false,
    inbox: false,
    external: false,
    createdBy: actor,
    createdAt: 1000,
    updatedBy: actor,
    updatedAt: 2000,
    activityAt: 2000,
    trashedAt: null,
  },
  body: "Hello",
  ancestors: [],
  children: [],
  backlinks: [],
  files: [],
  revisions: [],
};

const cleanDraft: KnowledgeDraft = {
  title: "Plan",
  description: "Weekly",
  tags: ["notes"],
  body: "Hello",
  base: 3,
};

describe("knowledgeDraft", () => {
  it("saves, loads, and clears drafts independently per page", () => {
    const draftA: KnowledgeDraft = { ...cleanDraft, body: "Draft A" };
    const draftB: KnowledgeDraft = { ...cleanDraft, title: "Other", body: "Draft B", sourceMarkdown: "---\n---\nB" };
    saveKnowledgeDraft("p1", draftA);
    saveKnowledgeDraft("p2", draftB);
    expect(loadKnowledgeDraft("p1")).toEqual(draftA);
    expect(loadKnowledgeDraft("p2")).toEqual(draftB);
    expect(loadKnowledgeDraft("missing")).toBeNull();
    clearKnowledgeDraft("p1");
    expect(loadKnowledgeDraft("p1")).toBeNull();
    expect(loadKnowledgeDraft("p2")).toEqual(draftB);
    saveKnowledgeDraft("p2", null);
    expect(loadKnowledgeDraft("p2")).toBeNull();
  });

  it("returns null for corrupt or invalid stored values", () => {
    sessionStorage.setItem("rei:knowledge-draft:bad1", "{not-json");
    sessionStorage.setItem("rei:knowledge-draft:bad2", JSON.stringify({ title: "T", tags: [1], body: "", base: 1 }));
    sessionStorage.setItem(
      "rei:knowledge-draft:bad3",
      JSON.stringify({ title: "T", description: "", tags: [], body: "", base: "NaN" }),
    );
    expect(loadKnowledgeDraft("bad1")).toBeNull();
    expect(loadKnowledgeDraft("bad2")).toBeNull();
    expect(loadKnowledgeDraft("bad3")).toBeNull();
  });

  it("detects dirty state for both field edits and markdown source edits", () => {
    expect(isKnowledgeDraftDirty(cleanDraft, page)).toBe(false);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, title: "Changed" }, page)).toBe(true);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, description: "New" }, page)).toBe(true);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, tags: ["notes", "x"] }, page)).toBe(true);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, body: "Updated" }, page)).toBe(true);

    const exactSource = serializeKnowledgeSource(page.page, page.body);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, sourceMarkdown: exactSource }, page)).toBe(false);
    expect(isKnowledgeDraftDirty({ ...cleanDraft, sourceMarkdown: `${exactSource}\nmore` }, page)).toBe(true);
  });
});
