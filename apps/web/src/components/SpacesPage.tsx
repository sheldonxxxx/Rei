import type { Agent, SpaceBlueprintSummary, SpaceSummary } from "@rei/protocol";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Checkbox } from "@/components/primitives/checkbox.tsx";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/primitives/empty.tsx";
import { Field } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect, NativeSelectOption } from "@/components/primitives/native-select.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import { Textarea } from "@/components/primitives/textarea.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { isImeKey } from "../lib/ime.ts";
import { navigate, spaceHref } from "../lib/route.ts";
import { ago } from "../lib/time.ts";
import { BackButton } from "./BackButton.tsx";
import { ConfirmDialog, DialogError } from "./dialogParts.tsx";
import { FilterButton, type FilterChip, FilterChips } from "./FilterButton.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { InlineAlert } from "./InlineAlert.tsx";
import { Modal } from "./Modal.tsx";
import { RowButton } from "./RowButton.tsx";
import { SearchField } from "./SearchField.tsx";
import { SpaceView } from "./SpaceView.tsx";
import { Tip } from "./Tip.tsx";
import { WorkspaceHeader } from "./WorkspaceHeader.tsx";

export const SPACES_TRASH_ROUTE = "trash";
const SEARCH_PAUSE_MS = 200;

export interface SpacesPageProps {
  api: Api;
  spaceId: string | null;
  rev: number;
  changedSpaceId: string | null;
  agents: Agent[];
  defaultAgentId: string;
  onUnauthorized: () => void;
  onNavigateSession: (sessionId: string | null) => void;
  onSpacesChanged?: () => void;
  onBack: () => void;
}

export function SpacesPage({
  api,
  spaceId,
  rev,
  changedSpaceId,
  agents,
  defaultAgentId,
  onUnauthorized,
  onNavigateSession,
  onSpacesChanged,
  onBack,
}: SpacesPageProps) {
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [trashedCount, setTrashedCount] = useState(0);
  const [tags, setTags] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  /** Whether a list is there to show: it stays on screen while the next one is on its way. */
  const [listed, setListed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"active" | "archived" | "all">("active");
  const [tagFilter, setTagFilter] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [starterChoice, setStarterChoice] = useState<string>("blank:a2ui");
  const [blueprints, setBlueprints] = useState<SpaceBlueprintSummary[]>([]);
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newTags, setNewTags] = useState<string[]>([]);
  const [newAgentId, setNewAgentId] = useState("");
  const [newAllowCdn, setNewAllowCdn] = useState(false);
  const [creating, setCreating] = useState(false);
  const creatingNow = useRef(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [trashed, setTrashed] = useState<SpaceSummary[]>([]);
  const [purgeTarget, setPurgeTarget] = useState<SpaceSummary | null>(null);
  const [purging, setPurging] = useState(false);

  const titleInputId = useId();
  const descInputId = useId();
  const agentSelectId = useId();
  const cdnCheckId = useId();

  // Typing asks the server once it pauses, and only the newest question's answer is shown.
  const [search, setSearch] = useState("");
  const typed = query.trim();
  useEffect(() => {
    if (typed === search) return;
    const timer = setTimeout(() => setSearch(typed), typed ? SEARCH_PAUSE_MS : 0);
    return () => clearTimeout(timer);
  }, [typed, search]);
  const asked = useRef(0);

  const loadOverview = useCallback(async () => {
    const mine = ++asked.current;
    setError(null);
    try {
      const [listRes, tagsRes] = await Promise.all([
        api.listSpaces({
          status: statusFilter,
          ...(search ? { q: search } : {}),
          ...(tagFilter ? { tag: tagFilter } : {}),
        }),
        api.spaceTags(),
      ]);
      if (mine !== asked.current) return;
      setSpaces(listRes.spaces);
      setTrashedCount(listRes.trashedCount);
      setTags(tagsRes.tags);
      setListed(true);
    } catch (e) {
      if (mine === asked.current) setError(describeError(e));
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }, [api, statusFilter, search, tagFilter]);

  const loadTrash = useCallback(async () => {
    setError(null);
    try {
      const res = await api.spaceTrash();
      setTrashed(res.spaces);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void rev;
    if (spaceId === SPACES_TRASH_ROUTE) {
      setLoading(true);
      void loadTrash();
    } else if (!spaceId) {
      setLoading(true);
      void loadOverview();
    }
  }, [spaceId, rev, loadOverview, loadTrash]);

  useEffect(() => {
    if (!createOpen) return;
    let cancelled = false;
    const fetchBlueprints = api.listSpaceBlueprints;
    if (!fetchBlueprints) {
      setBlueprints([]);
      return;
    }
    fetchBlueprints()
      .then((res) => {
        if (!cancelled) setBlueprints(res.blueprints);
      })
      .catch(() => {
        if (!cancelled) setBlueprints([]);
      });
    return () => {
      cancelled = true;
    };
  }, [api, createOpen]);

  const selectedBlueprint = useMemo(
    () => blueprints.find((b) => b.id === starterChoice) ?? null,
    [blueprints, starterChoice],
  );
  const isCanvasStarter = starterChoice === "blank:canvas" || selectedBlueprint?.viewKind === "canvas";

  function selectStarter(choice: string) {
    setStarterChoice(choice);
    const bp = blueprints.find((b) => b.id === choice);
    if (bp) {
      if (!newTitle.trim()) setNewTitle(bp.name.replace(/\s*\(Canvas\)$/i, ""));
      if (!newDesc.trim()) setNewDesc(bp.description);
      if (newTags.length === 0 && bp.tags.length > 0) setNewTags(bp.tags);
    }
  }

  async function createSpace() {
    if (creatingNow.current) return; // a second Enter or click while the first is on its way
    if (!newTitle.trim()) {
      setCreateError("Enter a title.");
      return;
    }
    creatingNow.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const res = await api.createSpace({
        title: newTitle.trim(),
        ...(newDesc.trim() ? { description: newDesc.trim() } : {}),
        ...(newTags.length ? { tags: newTags } : {}),
        ...(newAgentId ? { pairedAgentId: newAgentId } : {}),
        ...(selectedBlueprint
          ? { blueprintId: selectedBlueprint.id }
          : starterChoice === "blank:canvas"
            ? { viewKind: "canvas" as const }
            : {}),
        ...(isCanvasStarter && newAllowCdn ? { canvasAllowCdn: true } : {}),
      });
      setCreateOpen(false);
      setStarterChoice("blank:a2ui");
      setNewTitle("");
      setNewDesc("");
      setNewTags([]);
      setNewAllowCdn(false);
      onSpacesChanged?.();
      navigate(spaceHref(res.space.space.id));
    } catch (e) {
      setCreateError(describeError(e));
    } finally {
      creatingNow.current = false;
      setCreating(false);
    }
  }

  async function togglePin(s: SpaceSummary) {
    try {
      await api.updateSpace(s.id, { pinned: !s.pinned });
      onSpacesChanged?.();
      await loadOverview();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function restoreFromTrash(s: SpaceSummary) {
    try {
      await api.restoreSpace(s.id);
      onSpacesChanged?.();
      await loadTrash();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function confirmPurge() {
    if (!purgeTarget) return;
    setPurging(true);
    try {
      await api.purgeSpace(purgeTarget.id);
      onSpacesChanged?.();
      await loadTrash();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setPurging(false);
      setPurgeTarget(null);
    }
  }

  const orderedSpaces = useMemo(() => {
    const pinned = spaces.filter((s) => s.pinned);
    const rest = spaces.filter((s) => !s.pinned);
    return [...pinned, ...rest];
  }, [spaces]);

  if (spaceId && spaceId !== SPACES_TRASH_ROUTE) {
    return (
      <SpaceView
        key={spaceId}
        api={api}
        spaceId={spaceId}
        rev={rev}
        changedSpaceId={changedSpaceId}
        agents={agents}
        defaultAgentId={defaultAgentId}
        onUnauthorized={onUnauthorized}
        onNavigateSession={onNavigateSession}
        onSpacesChanged={onSpacesChanged}
      />
    );
  }

  if (spaceId === SPACES_TRASH_ROUTE) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <WorkspaceHeader
          back={<BackButton label="Back to Spaces" onClick={() => navigate(spaceHref())} />}
          title="Spaces Trash"
          meta={<span className="text-xs text-muted-foreground">Items stay in Trash for 30 days.</span>}
        />
        <main className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
            {error && <InlineAlert>{error}</InlineAlert>}
            {loading ? (
              <p className="text-sm text-muted-foreground">Loading Trash…</p>
            ) : trashed.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Trash is empty</EmptyTitle>
                  <EmptyDescription>
                    Trashed Spaces appear here for 30 days before they are permanently removed.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {trashed.map((s) => (
                  <li
                    key={s.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-card p-3.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{s.title}</div>
                      {s.description && <p className="m-0 truncate text-xs text-muted-foreground">{s.description}</p>}
                      {s.trashedAt && <span className="text-xs text-muted-foreground">Trashed {ago(s.trashedAt)}</span>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" variant="outline" onClick={() => void restoreFromTrash(s)}>
                        Restore
                      </Button>
                      <Button type="button" size="sm" variant="destructive" onClick={() => setPurgeTarget(s)}>
                        Delete permanently
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </main>
        {purgeTarget && (
          <ConfirmDialog
            title={`Delete "${purgeTarget.title}" permanently?`}
            description="This permanently removes the Space and all of its revision history."
            confirmLabel="Delete permanently"
            tone="destructive"
            busy={purging}
            onConfirm={() => void confirmPurge()}
            onCancel={() => setPurgeTarget(null)}
          />
        )}
      </div>
    );
  }

  const spaceFilterChips: FilterChip[] = [
    ...(statusFilter !== "active"
      ? [
          {
            key: "status",
            label: `Status: ${statusFilter === "archived" ? "Archived" : "All"}`,
            onRemove: () => setStatusFilter("active"),
          },
        ]
      : []),
    ...(tagFilter !== ""
      ? [
          {
            key: "tag",
            label: `Tag: ${tagFilter}`,
            onRemove: () => setTagFilter(""),
          },
        ]
      : []),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <WorkspaceHeader
        back={<BackButton onClick={onBack} className="md:hidden" />}
        title="Spaces"
        toolbar={
          <>
            <SearchField
              value={query}
              onChange={setQuery}
              label="Search Spaces"
              placeholder="Search Spaces…"
              wrapperClassName="w-48 max-w-xs"
            />
            <FilterButton active={statusFilter !== "active" || tagFilter !== ""}>
              <div className="grid gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Status</span>
                <NativeSelect
                  aria-label="Filter status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value as "active" | "archived" | "all")}
                >
                  <NativeSelectOption value="active">Active</NativeSelectOption>
                  <NativeSelectOption value="archived">Archived</NativeSelectOption>
                  <NativeSelectOption value="all">All</NativeSelectOption>
                </NativeSelect>
              </div>
              {tags.length > 0 && (
                <div className="grid gap-1.5">
                  <span className="text-xs font-medium text-muted-foreground">Tag</span>
                  <NativeSelect
                    aria-label="Filter tag"
                    value={tagFilter}
                    onChange={(e) => setTagFilter(e.target.value)}
                  >
                    <NativeSelectOption value="">All tags</NativeSelectOption>
                    {tags.map((t) => (
                      <NativeSelectOption key={t} value={t}>
                        {t}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
              {(statusFilter !== "active" || tagFilter !== "" || query !== "") && (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => {
                    setStatusFilter("active");
                    setTagFilter("");
                    setQuery("");
                  }}
                >
                  Reset filters
                </Button>
              )}
            </FilterButton>
          </>
        }
        chips={
          <FilterChips
            chips={spaceFilterChips}
            onClearAll={() => {
              setStatusFilter("active");
              setTagFilter("");
              setQuery("");
            }}
          />
        }
        actions={
          <>
            <IconButton
              icon="trash"
              label="Trash"
              className="relative"
              onClick={() => navigate(spaceHref(SPACES_TRASH_ROUTE))}
            >
              {trashedCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute right-0.5 top-0.5 h-4 min-w-4 rounded-full bg-secondary px-1 text-center text-[0.6875rem] font-semibold leading-4 text-secondary-foreground"
                >
                  {trashedCount}
                </span>
              )}
            </IconButton>
            <Button
              type="button"
              size="sm"
              className="max-sm:size-11 max-sm:px-0"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
            >
              <Icon name="plus" data-icon="inline-start" />
              <span className="max-sm:sr-only">New Space</span>
            </Button>
          </>
        }
      />

      <main className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
          {error && <InlineAlert>{error}</InlineAlert>}
          {loading && !listed ? (
            <p className="text-sm text-muted-foreground">Loading Spaces…</p>
          ) : orderedSpaces.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{query || tagFilter ? "No matching Spaces" : "No Spaces yet"}</EmptyTitle>
                <EmptyDescription>
                  Spaces are persistent agent-maintained interactive workspaces for trackers, boards, and trip plans.
                </EmptyDescription>
              </EmptyHeader>
              <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                Create your first Space
              </Button>
            </Empty>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-busy={loading}>
              {orderedSpaces.map((s) => (
                <li
                  key={s.id}
                  className="group flex items-center gap-3 rounded-2xl border bg-card px-4 py-3 transition-colors hover:bg-muted/40"
                >
                  <a
                    href={spaceHref(s.id)}
                    className="flex min-w-0 flex-1 flex-col gap-1 no-underline"
                    onClick={(ev) => {
                      ev.preventDefault();
                      navigate(spaceHref(s.id));
                    }}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-semibold text-foreground">{s.title}</span>
                      {s.hasUnreadChanges && (
                        <span
                          className="inline-block size-2 shrink-0 rounded-full bg-primary"
                          role="img"
                          aria-label="Unread changes"
                        />
                      )}
                      {s.viewKind === "canvas" && <Badge variant="secondary">Canvas</Badge>}
                      {s.pinned && s.pinScheduleJson && <Badge variant="outline">Scheduled</Badge>}
                      {s.status === "archived" && <Badge variant="secondary">Archived</Badge>}
                      {s.taint.length > 0 && <Badge variant="outline">Outside content</Badge>}
                      <span className="text-xs text-muted-foreground">r{s.revision}</span>
                      <span className="text-xs text-muted-foreground">· {ago(s.updatedAt)}</span>
                    </div>
                    {s.description && <p className="m-0 truncate text-xs text-muted-foreground">{s.description}</p>}
                    {s.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {s.tags.map((t) => (
                          <Badge key={t} variant="secondary" className="text-[11px]">
                            {t}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </a>
                  <Tip label={s.pinned ? "Unpin Space" : "Pin Space"}>
                    <Button
                      type="button"
                      variant={s.pinned ? "secondary" : "ghost"}
                      size="icon-sm"
                      aria-label={s.pinned ? `Unpin ${s.title}` : `Pin ${s.title}`}
                      onClick={() => void togglePin(s)}
                    >
                      <Icon name="pin" />
                    </Button>
                  </Tip>
                </li>
              ))}
            </ul>
          )}
        </div>
      </main>

      <Modal
        open={createOpen}
        title="New Space"
        busy={creating}
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <Button type="button" variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={creating} onClick={() => void createSpace()}>
              {creating ? "Creating…" : "Create Space"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Field>
            <Label>Starter</Label>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {[
                { id: "blank:a2ui", name: "Blank A2UI", desc: "Clean structured layout", viewKind: "a2ui" as const },
                {
                  id: "blank:canvas",
                  name: "Blank Canvas",
                  desc: "Custom HTML/CSS/JS mini-app",
                  viewKind: "canvas" as const,
                },
                ...blueprints.map((b) => ({
                  id: b.id,
                  name: b.name,
                  desc: b.description,
                  viewKind: b.viewKind,
                })),
              ].map((item) => {
                const selected = starterChoice === item.id;
                return (
                  <RowButton
                    key={item.id}
                    onClick={() => selectStarter(item.id)}
                    className={`flex flex-col items-start gap-0.5 rounded-2xl border px-2.5 py-2 text-xs ${
                      selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="truncate font-medium text-foreground">{item.name}</span>
                      {item.viewKind === "canvas" && (
                        <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                          Canvas
                        </Badge>
                      )}
                    </div>
                    <span className="line-clamp-1 text-[11px] text-muted-foreground">{item.desc}</span>
                  </RowButton>
                );
              })}
            </div>
          </Field>
          <Field>
            <Label htmlFor={titleInputId}>Title</Label>
            <Input
              id={titleInputId}
              placeholder="e.g. Kyoto Trip Plan"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeKey(e)) void createSpace();
              }}
            />
          </Field>
          <Field>
            <Label htmlFor={descInputId}>Description (optional)</Label>
            <Textarea
              id={descInputId}
              rows={2}
              placeholder="What should live here…"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
          </Field>
          <Field>
            <Label>Tags</Label>
            <TagInput value={newTags} onChange={setNewTags} placeholder="Add tag…" />
          </Field>
          <Field>
            <Label htmlFor={agentSelectId}>Paired agent</Label>
            <NativeSelect id={agentSelectId} value={newAgentId} onChange={(e) => setNewAgentId(e.target.value)}>
              <NativeSelectOption value="">
                Default ({agents.find((a) => a.id === defaultAgentId)?.name ?? "Default"})
              </NativeSelectOption>
              {agents.map((a) => (
                <NativeSelectOption key={a.id} value={a.id}>
                  {a.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          {isCanvasStarter && (
            <div className="flex items-center gap-2 pt-1">
              <Checkbox
                id={cdnCheckId}
                checked={newAllowCdn}
                onCheckedChange={(checked) => setNewAllowCdn(Boolean(checked))}
              />
              <label htmlFor={cdnCheckId} className="text-xs text-foreground">
                Allow curated CDN libraries (jsdelivr, unpkg, esm.sh, cdnjs)
              </label>
            </div>
          )}
          {createError && <DialogError>{createError}</DialogError>}
        </div>
      </Modal>
    </div>
  );
}
