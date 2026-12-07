import type {
  Agent,
  Connector,
  ConnectorToolsResponse,
  SpaceAccessEntry,
  SpaceDataOp,
  SpaceDetail,
  SpaceRevision,
  Surface,
  SurfaceActionRequest,
} from "@rei/protocol";
import { cn } from "cn";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Checkbox } from "@/components/primitives/checkbox.tsx";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/primitives/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/primitives/dropdown-menu.tsx";
import { Field } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect, NativeSelectOption } from "@/components/primitives/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/primitives/popover.tsx";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/primitives/sheet.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import { Textarea } from "@/components/primitives/textarea.tsx";
import type { Api } from "../api/client.ts";
import { ApiError, describeError } from "../api/client.ts";
import { newId } from "../lib/id.ts";
import { navigate, sessionHref, spaceHref } from "../lib/route.ts";
import { ago } from "../lib/time.ts";
import { ChatView } from "./ChatView.tsx";
import { ConfirmDialog, DialogError } from "./dialogParts.tsx";
import { Icon } from "./Icon.tsx";
import { SurfaceContext } from "./surface/context.tsx";
import { SurfaceView } from "./surface/SurfaceView.tsx";
import { Tip } from "./Tip.tsx";

export interface SpaceViewProps {
  api: Api;
  spaceId: string;
  rev: number;
  changedSpaceId: string | null;
  agents: Agent[];
  defaultAgentId: string;
  onUnauthorized: () => void;
  onNavigateSession: (sessionId: string | null) => void;
  onSpacesChanged?: () => void;
}

export function SpaceView({
  api,
  spaceId,
  rev,
  changedSpaceId,
  agents,
  defaultAgentId,
  onUnauthorized,
  onNavigateSession,
  onSpacesChanged,
}: SpaceViewProps) {
  const [detail, setDetail] = useState<SpaceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement>(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [inspectRev, setInspectRev] = useState<SpaceRevision | null>(null);
  const [restoringRev, setRestoringRev] = useState<number | null>(null);

  const [accessOpen, setAccessOpen] = useState(false);
  const [accessEntries, setAccessEntries] = useState<SpaceAccessEntry[] | null>(null);
  const [accessBusy, setAccessBusy] = useState<string | null>(null);

  const [feedsOpen, setFeedsOpen] = useState(false);
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [connectorTools, setConnectorTools] = useState<ConnectorToolsResponse["tools"]>([]);
  const [feedConnectorId, setFeedConnectorId] = useState("");
  const [feedTool, setFeedTool] = useState("");
  const [feedTargetPath, setFeedTargetPath] = useState("/feed");
  const [feedIntervalSec, setFeedIntervalSec] = useState("900");
  const [feedBusy, setFeedBusy] = useState(false);

  const [metaOpen, setMetaOpen] = useState(false);
  const [descDraft, setDescDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [agentDraft, setAgentDraft] = useState("");
  const [metaBusy, setMetaBusy] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  const [trashConfirm, setTrashConfirm] = useState(false);
  const [trashBusy, setTrashBusy] = useState(false);

  const [chatOpen, setChatOpen] = useState(false);
  const [chatSessionId, setChatSessionId] = useState<string | null>(null);
  const [chatBooting, setChatBooting] = useState(false);

  const metaDescId = useId();
  const metaAgentId = useId();

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getSpace(spaceId);
      setDetail(res.space);
      if (res.space.space.pairedSessionId) setChatSessionId(res.space.space.pairedSessionId);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setLoading(false);
    }
  }, [api, spaceId]);

  useEffect(() => {
    setLoading(true);
    setChatOpen(false);
    setChatSessionId(null);
    void load();
  }, [load]);

  useEffect(() => {
    if (rev === 0) return;
    if (changedSpaceId && changedSpaceId !== spaceId) return;
    void load();
  }, [rev, changedSpaceId, spaceId, load]);

  useEffect(() => {
    if (editingTitle) titleInputRef.current?.focus();
  }, [editingTitle]);

  const loadAccess = useCallback(async () => {
    try {
      const res = await api.getSpaceAccess(spaceId);
      setAccessEntries(res.agents);
    } catch (e) {
      setError(describeError(e));
    }
  }, [api, spaceId]);

  useEffect(() => {
    if (accessOpen) void loadAccess();
  }, [accessOpen, loadAccess]);

  useEffect(() => {
    if (!feedsOpen) return;
    let alive = true;
    void api.getConnectors().then(
      (res) => {
        if (!alive) return;
        setConnectors(res.connectors);
        if (res.connectors.length > 0 && !feedConnectorId) {
          setFeedConnectorId(res.connectors[0]!.id);
        }
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [api, feedsOpen, feedConnectorId]);

  useEffect(() => {
    if (!feedsOpen || !feedConnectorId) {
      setConnectorTools([]);
      setFeedTool("");
      return;
    }
    let alive = true;
    void api.getConnectorTools(feedConnectorId).then(
      (res) => {
        if (!alive) return;
        setConnectorTools(res.tools);
        if (res.tools.length > 0)
          setFeedTool((prev) => (res.tools.some((t) => t.name === prev) ? prev : res.tools[0]!.name));
      },
      () => {
        if (alive) setConnectorTools([]);
      },
    );
    return () => {
      alive = false;
    };
  }, [api, feedsOpen, feedConnectorId]);

  async function saveTitle() {
    if (!detail) return;
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (!next || next === detail.space.title) return;
    try {
      const res = await api.updateSpace(detail.space.id, { title: next });
      setDetail(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function togglePinned() {
    if (!detail) return;
    try {
      const res = await api.updateSpace(detail.space.id, { pinned: !detail.space.pinned });
      setDetail(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function toggleArchive() {
    if (!detail) return;
    const next = detail.space.status === "archived" ? "active" : "archived";
    try {
      const res = await api.updateSpace(detail.space.id, { status: next });
      setDetail(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function markCaughtUp() {
    if (!detail) return;
    try {
      const res = await api.markSpaceViewed(detail.space.id);
      setDetail(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function handleMutate(op: SpaceDataOp) {
    if (!detail) return;
    try {
      const res = await api.mutateSpace(detail.space.id, {
        requestId: newId(),
        baseRevision: detail.space.revision,
        ...op,
      });
      setDetail(res.space);
      onSpacesChanged?.();
    } catch (e) {
      if (e instanceof ApiError && e.code === "stale_revision") {
        await load();
      }
      throw e;
    }
  }

  async function handleAction(_surface: Surface, req: SurfaceActionRequest) {
    if (!detail) return;
    const res = await api.spaceAction(detail.space.id, {
      requestId: req.requestId,
      revision: detail.space.revision,
      action: req.action,
      dataModel: req.dataModel,
    });
    setChatSessionId(res.sessionId);
    setChatOpen(true);
    onSpacesChanged?.();
  }

  async function openPairedChat() {
    if (!detail) return;
    if (chatOpen) {
      setChatOpen(false);
      return;
    }
    setChatOpen(true);
    if (chatSessionId || detail.space.pairedSessionId) {
      setChatSessionId(chatSessionId ?? detail.space.pairedSessionId);
      return;
    }
    setChatBooting(true);
    try {
      const res = await api.ensureSpacePairedSession(detail.space.id, {
        ...(detail.space.pairedAgentId
          ? { agentId: detail.space.pairedAgentId }
          : defaultAgentId
            ? { agentId: defaultAgentId }
            : {}),
      });
      setChatSessionId(res.sessionId);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              space: { ...prev.space, pairedSessionId: res.sessionId, pairedAgentId: res.agentId },
            }
          : prev,
      );
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
      setChatOpen(false);
    } finally {
      setChatBooting(false);
    }
  }

  async function inspectRevision(revRow: SpaceRevision) {
    if (revRow.dataModel) {
      setInspectRev(revRow);
      return;
    }
    try {
      const res = await api.getSpaceRevision(spaceId, revRow.revision);
      setInspectRev(res.revision);
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function restoreRevision(revision: number) {
    if (!detail) return;
    setRestoringRev(revision);
    try {
      const res = await api.restoreSpaceRevision(detail.space.id, revision);
      setDetail(res.space);
      setInspectRev(null);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setRestoringRev(null);
    }
  }

  async function toggleAgentAccess(entry: SpaceAccessEntry, allow: boolean) {
    if (!detail) return;
    setAccessBusy(entry.agentId);
    try {
      const res = await api.updateSpaceAccess(detail.space.id, {
        updates: [{ agentId: entry.agentId, allow }],
      });
      setAccessEntries(res.agents);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setAccessBusy(null);
    }
  }

  async function addFeed() {
    if (!detail || !feedConnectorId || !feedTool || !feedTargetPath.trim()) return;
    setFeedBusy(true);
    try {
      const intervalNum = Number.parseInt(feedIntervalSec, 10);
      await api.createSpaceFeed(detail.space.id, {
        targetPath: feedTargetPath.trim().startsWith("/") ? feedTargetPath.trim() : `/${feedTargetPath.trim()}`,
        sourceKind: "connector_tool",
        config: { connectorId: feedConnectorId, tool: feedTool, args: {} },
        intervalSec: Number.isFinite(intervalNum) && intervalNum > 0 ? intervalNum : null,
      });
      await load();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setFeedBusy(false);
    }
  }

  async function saveMeta() {
    if (!detail) return;
    setMetaBusy(true);
    setMetaError(null);
    try {
      const res = await api.updateSpace(detail.space.id, {
        description: descDraft.trim(),
        tags: tagsDraft,
        pairedAgentId: agentDraft || null,
      });
      setDetail(res.space);
      setMetaOpen(false);
      onSpacesChanged?.();
    } catch (e) {
      setMetaError(describeError(e));
    } finally {
      setMetaBusy(false);
    }
  }

  async function confirmTrash() {
    if (!detail) return;
    setTrashBusy(true);
    try {
      await api.trashSpace(detail.space.id);
      onSpacesChanged?.();
      navigate(spaceHref());
    } catch (e) {
      setError(describeError(e));
    } finally {
      setTrashBusy(false);
      setTrashConfirm(false);
    }
  }

  const surface: Surface | null = useMemo(() => {
    if (!detail) return null;
    return {
      surfaceId: detail.space.id,
      sessionId: detail.space.pairedSessionId ?? detail.space.id,
      runId: "",
      updatedAt: detail.space.updatedAt,
      title: detail.space.title,
      revision: detail.space.revision,
      protocolVersion: detail.protocolVersion,
      state: detail.space.status === "archived" ? "frozen" : "idle",
      message: {
        version: "1.0",
        createSurface: {
          surfaceId: detail.space.id,
          catalogId: detail.catalogId,
          components: detail.components,
          dataModel: detail.dataModel,
        },
      },
      fallback: detail.fallback,
    };
  }, [detail]);

  const unreadRevisions = useMemo(() => {
    if (!detail?.space.hasUnreadChanges) return [];
    return detail.revisions.filter((r) => r.revision > detail.space.lastViewedRevision);
  }, [detail]);

  const hasOutsideContent = useMemo(() => {
    if (!detail) return false;
    return detail.space.taint.length > 0 || detail.revisions.some((r) => r.hadOutsideContent);
  }, [detail]);

  const pairedAgent = useMemo(() => {
    if (!detail) return null;
    const id = detail.space.pairedAgentId ?? defaultAgentId;
    return agents.find((a) => a.id === id) ?? agents[0] ?? null;
  }, [agents, defaultAgentId, detail]);

  if (loading && !detail) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">Loading Space…</div>
    );
  }

  if (!detail || !surface) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-6">
        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => navigate(spaceHref())}>
            <Icon name="back" size={16} /> Spaces
          </Button>
        </div>
        <p role="alert" className="form-error">
          {error ?? "This Space could not be loaded."}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 pt-[calc(0.625rem+var(--safe-t))]">
          <Tip label="All Spaces">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Back to Spaces"
              onClick={() => navigate(spaceHref())}
            >
              <Icon name="back" size={16} />
            </Button>
          </Tip>

          {editingTitle ? (
            <Input
              ref={titleInputRef}
              aria-label="Space title"
              className="h-8 max-w-xs font-semibold"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveTitle();
                if (e.key === "Escape") setEditingTitle(false);
              }}
            />
          ) : (
            <button
              type="button"
              className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-base font-semibold hover:bg-muted"
              title="Click to rename"
              onClick={() => {
                setTitleDraft(detail.space.title);
                setEditingTitle(true);
              }}
            >
              {detail.space.title}
            </button>
          )}

          <span className="text-xs text-muted-foreground">r{detail.space.revision}</span>

          {detail.space.status === "archived" && <Badge variant="secondary">Archived</Badge>}
          {hasOutsideContent && (
            <Tip label="Outside content from web reads or connectors contributed to this Space">
              <Badge variant="outline">Outside content</Badge>
            </Tip>
          )}

          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Tip label={detail.space.pinned ? "Unpin Space" : "Pin Space"}>
              <Button
                type="button"
                variant={detail.space.pinned ? "secondary" : "ghost"}
                size="icon-sm"
                className="h-8 w-8"
                aria-label={detail.space.pinned ? "Unpin Space" : "Pin Space"}
                onClick={() => void togglePinned()}
              >
                <Icon name="pin" size={15} />
              </Button>
            </Tip>

            <Popover open={accessOpen} onOpenChange={setAccessOpen}>
              <PopoverTrigger asChild>
                <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5" aria-label="Agents">
                  <Icon name="shield" size={14} />
                  <span className="max-sm:hidden">Agents</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80">
                <div className="flex flex-col gap-2">
                  <p className="m-0 text-sm font-semibold">Agent access</p>
                  <p className="m-0 text-xs text-muted-foreground">
                    Choose which scoped agents can see this Space. Change Off / Read / Read & write in Agent Settings.
                  </p>
                  <ul className="m-0 flex max-h-60 list-none flex-col gap-1.5 overflow-y-auto p-0">
                    {(accessEntries ?? []).map((entry) => {
                      const disabled =
                        entry.capability === "off" || entry.scopeMode === "all" || accessBusy === entry.agentId;
                      return (
                        <li
                          key={entry.agentId}
                          className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-sm"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium">{entry.agentName}</div>
                            <div className="text-xs text-muted-foreground">
                              {entry.capability === "off"
                                ? "Spaces off"
                                : entry.scopeMode === "all"
                                  ? `All Spaces (${entry.capability === "read_write" ? "read & write" : "read only"})`
                                  : entry.capability === "read_write"
                                    ? "Selected Spaces · read & write"
                                    : "Selected Spaces · read only"}
                            </div>
                          </div>
                          <Checkbox
                            aria-label={`Allow ${entry.agentName}`}
                            checked={entry.hasAccess}
                            disabled={disabled}
                            onCheckedChange={(checked) => void toggleAgentAccess(entry, checked === true)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </PopoverContent>
            </Popover>

            <Popover open={feedsOpen} onOpenChange={setFeedsOpen}>
              <PopoverTrigger asChild>
                <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5" aria-label="Feeds">
                  <Icon name="reload" size={14} />
                  <span className="max-sm:hidden">Feeds</span>
                  {detail.feeds.length > 0 && (
                    <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                      {detail.feeds.length}
                    </Badge>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80">
                <div className="flex flex-col gap-3">
                  <p className="m-0 text-sm font-semibold">Live Connector Feeds</p>
                  {detail.feeds.length === 0 ? (
                    <p className="m-0 text-xs text-muted-foreground">
                      No feeds attached. Connect a read-only connector tool to refresh a path without an LLM turn.
                    </p>
                  ) : (
                    <ul className="m-0 flex max-h-48 list-none flex-col gap-2 overflow-y-auto p-0">
                      {detail.feeds.map((f) => (
                        <li key={f.id} className="flex flex-col gap-1 rounded-lg border p-2 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <code className="font-mono font-medium">{f.targetPath}</code>
                            <Badge variant={f.status === "error" ? "destructive" : "secondary"}>{f.status}</Badge>
                          </div>
                          <span className="text-muted-foreground">
                            {f.config.tool ?? f.sourceKind}
                            {f.lastSyncedAt ? ` · synced ${ago(f.lastSyncedAt)}` : ""}
                          </span>
                          {f.lastError && <span className="text-destructive">{f.lastError}</span>}
                          <div className="flex items-center gap-1 pt-0.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => void api.refreshSpaceFeed(detail.space.id, f.id).then(load)}
                            >
                              Refresh
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => void api.deleteSpaceFeed(detail.space.id, f.id).then(load)}
                            >
                              Remove
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}

                  {connectors.length > 0 && (
                    <div className="flex flex-col gap-2 border-t pt-2">
                      <span className="text-xs font-medium">Add feed</span>
                      <NativeSelect
                        aria-label="Feed connector"
                        value={feedConnectorId}
                        onChange={(e) => setFeedConnectorId(e.target.value)}
                      >
                        {connectors.map((c) => (
                          <NativeSelectOption key={c.id} value={c.id}>
                            {c.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <NativeSelect
                        aria-label="Feed tool"
                        value={feedTool}
                        onChange={(e) => setFeedTool(e.target.value)}
                      >
                        {connectorTools.map((t) => (
                          <NativeSelectOption key={t.name} value={t.name}>
                            {t.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <div className="flex gap-1.5">
                        <Input
                          aria-label="Target path"
                          className="h-8 text-xs"
                          placeholder="/feed"
                          value={feedTargetPath}
                          onChange={(e) => setFeedTargetPath(e.target.value)}
                        />
                        <Input
                          aria-label="Interval seconds"
                          className="h-8 w-20 text-xs"
                          placeholder="900"
                          value={feedIntervalSec}
                          onChange={(e) => setFeedIntervalSec(e.target.value)}
                        />
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        disabled={feedBusy || !feedConnectorId || !feedTool}
                        onClick={() => void addFeed()}
                      >
                        {feedBusy ? "Adding…" : "Add feed"}
                      </Button>
                    </div>
                  )}
                </div>
              </PopoverContent>
            </Popover>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5"
              aria-label="History"
              onClick={() => setHistoryOpen(true)}
            >
              <Icon name="clock" size={14} />
              <span className="max-sm:hidden">History</span>
            </Button>

            <Button
              type="button"
              variant={chatOpen ? "default" : "outline"}
              size="sm"
              className="h-8 gap-1.5"
              onClick={() => void openPairedChat()}
            >
              <Icon name="chat" size={14} />
              <span>{pairedAgent ? `Chat · ${pairedAgent.name}` : "Chat"}</span>
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" className="h-8 w-8" aria-label="Space options">
                  <Icon name="more" size={16} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  onSelect={() => {
                    setDescDraft(detail.space.description);
                    setTagsDraft(detail.space.tags);
                    setAgentDraft(detail.space.pairedAgentId ?? "");
                    setMetaError(null);
                    setMetaOpen(true);
                  }}
                >
                  <Icon name="edit" size={15} /> Details & tags
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void toggleArchive()}>
                  <Icon name="branch" size={15} /> {detail.space.status === "archived" ? "Unarchive" : "Archive"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => setTrashConfirm(true)}>
                  <Icon name="trash" size={15} /> Move to Trash
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        {error && (
          <p role="alert" className="form-error mx-4 mt-3">
            {error}
          </p>
        )}

        {detail.space.hasUnreadChanges && (
          <div className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border bg-muted/40 px-3.5 py-2 text-xs">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium text-foreground">
                Updated while away (r{detail.space.lastViewedRevision} → r{detail.space.revision})
              </span>
              {unreadRevisions.length > 0 && (
                <span className="truncate text-muted-foreground">
                  {unreadRevisions
                    .slice(0, 3)
                    .map((r) => `r${r.revision}: ${r.summary || r.actor.name}`)
                    .join(" · ")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={() => setHistoryOpen(true)}>
                View history
              </Button>
              <Button type="button" size="xs" onClick={() => void markCaughtUp()}>
                Mark caught up
              </Button>
            </div>
          </div>
        )}

        <main className="min-h-0 flex-1 overflow-y-auto px-4 py-5 md:px-6">
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
            {(detail.space.description || detail.space.tags.length > 0) && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {detail.space.description && <span>{detail.space.description}</span>}
                {detail.space.tags.map((t) => (
                  <Badge key={t} variant="secondary" className="text-[11px]">
                    {t}
                  </Badge>
                ))}
              </div>
            )}

            <SurfaceContext.Provider
              value={{
                mutate: detail.space.status === "archived" ? undefined : handleMutate,
                sendAction: detail.space.status === "archived" ? undefined : handleAction,
                loadKnowledgePage: (pid) => api.getKnowledgePage(pid),
              }}
            >
              <SurfaceView surface={surface} hideHeader />
            </SurfaceContext.Provider>
          </div>
        </main>
      </div>

      {chatOpen && (
        <aside
          aria-label="Space paired chat"
          className={cn(
            "flex min-h-0 flex-col border-t bg-background md:w-[420px] md:shrink-0 md:border-l md:border-t-0 max-md:h-[55vh]",
          )}
        >
          <div className="flex items-center justify-between border-b px-3 py-2 text-xs font-medium">
            <span className="truncate">Paired chat{pairedAgent ? ` · ${pairedAgent.name}` : ""}</span>
            <div className="flex items-center gap-1">
              {chatSessionId && (
                <Button type="button" variant="ghost" size="xs" onClick={() => onNavigateSession(chatSessionId)}>
                  Open full
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Close chat drawer"
                onClick={() => setChatOpen(false)}
              >
                <Icon name="close" size={14} />
              </Button>
            </div>
          </div>
          {chatBooting || !chatSessionId ? (
            <div className="flex flex-1 items-center justify-center p-4 text-xs text-muted-foreground">
              Starting paired chat…
            </div>
          ) : (
            <ChatView
              key={chatSessionId}
              api={api}
              sessionId={chatSessionId}
              agents={agents}
              defaultAgentId={defaultAgentId}
              missing={false}
              onBack={() => setChatOpen(false)}
              onNavigate={onNavigateSession}
              onUnauthorized={onUnauthorized}
            />
          )}
        </aside>
      )}

      <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent side="right" className="w-full sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>Revision history</SheetTitle>
            <SheetDescription>Restore any prior snapshot as a new forward revision.</SheetDescription>
          </SheetHeader>
          <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
            {detail.revisions.map((r) => (
              <div key={r.revision} className="flex flex-col gap-1.5 rounded-2xl border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold">r{r.revision}</span>
                  <Badge variant="outline" className="text-[11px]">
                    {r.actor.kind}: {r.actor.name}
                  </Badge>
                  {r.hadOutsideContent && (
                    <Badge variant="outline" className="text-[11px]">
                      Outside content
                    </Badge>
                  )}
                  <span className="ml-auto text-xs text-muted-foreground">{ago(r.createdAt)}</span>
                </div>
                {r.summary && <p className="m-0 text-xs text-muted-foreground">{r.summary}</p>}
                {r.changedPaths.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {r.changedPaths.map((p) => (
                      <code key={p} className="rounded bg-muted px-1.5 py-0.5 text-[11px]">
                        {p}
                      </code>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {r.sessionId && (
                    <a
                      href={sessionHref(r.sessionId)}
                      className="text-xs text-primary underline"
                      onClick={(ev) => {
                        ev.preventDefault();
                        onNavigateSession(r.sessionId);
                      }}
                    >
                      Trace
                    </a>
                  )}
                  <Button type="button" variant="ghost" size="xs" onClick={() => void inspectRevision(r)}>
                    Inspect
                  </Button>
                  {r.revision !== detail.space.revision && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={restoringRev === r.revision}
                      onClick={() => void restoreRevision(r.revision)}
                    >
                      {restoringRev === r.revision ? "Restoring…" : "Restore"}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
          {inspectRev && (
            <div className="mt-3 flex max-h-60 flex-col gap-1.5 overflow-auto rounded-2xl border bg-muted/40 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold">Snapshot r{inspectRev.revision}</span>
                <Button type="button" variant="ghost" size="xs" onClick={() => setInspectRev(null)}>
                  Close
                </Button>
              </div>
              <pre className="m-0 overflow-x-auto font-mono text-[11px]">
                {JSON.stringify(inspectRev.dataModel ?? {}, null, 2)}
              </pre>
            </div>
          )}
        </SheetContent>
      </Sheet>

      <Dialog open={metaOpen} onOpenChange={setMetaOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Space details</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <Field>
              <Label htmlFor={metaDescId}>Description</Label>
              <Textarea
                id={metaDescId}
                rows={2}
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                placeholder="What this workspace tracks…"
              />
            </Field>
            <Field>
              <Label>Tags</Label>
              <TagInput value={tagsDraft} onChange={setTagsDraft} placeholder="Add tag…" />
            </Field>
            <Field>
              <Label htmlFor={metaAgentId}>Paired agent</Label>
              <NativeSelect id={metaAgentId} value={agentDraft} onChange={(e) => setAgentDraft(e.target.value)}>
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
            {metaError && <DialogError>{metaError}</DialogError>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setMetaOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={metaBusy} onClick={() => void saveMeta()}>
              {metaBusy ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {trashConfirm && (
        <ConfirmDialog
          title={`Move "${detail.space.title}" to Trash?`}
          description="You can restore it from Trash for 30 days."
          confirmLabel="Move to Trash"
          tone="destructive"
          busy={trashBusy}
          onConfirm={() => void confirmTrash()}
          onCancel={() => setTrashConfirm(false)}
        />
      )}
    </div>
  );
}
