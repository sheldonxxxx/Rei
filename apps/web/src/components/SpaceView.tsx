import {
  type Agent,
  type Attachment,
  type Connector,
  type ConnectorToolsResponse,
  parsePinSchedule,
  type SpaceAccessEntry,
  type SpaceDataOp,
  type SpaceDataOpKind,
  type SpaceDetail,
  type SpaceFeedSourceKind,
  type SpacePinSchedule,
  type SpaceRevision,
  type Surface,
  type SurfaceActionRequest,
  validatePinScheduleJson,
} from "@rei/protocol";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Checkbox } from "@/components/primitives/checkbox.tsx";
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
import { TagInput } from "@/components/primitives/tag-input.tsx";
import { Textarea } from "@/components/primitives/textarea.tsx";
import type { Api } from "../api/client.ts";
import { ApiError, describeError } from "../api/client.ts";
import { newId } from "../lib/id.ts";
import { libraryHref, versionAttachment } from "../lib/library.ts";
import { knowledgeHref, navigate, sessionHref, spaceHref } from "../lib/route.ts";
import { SpaceEdits } from "../lib/spaceEdits.ts";
import { ago } from "../lib/time.ts";
import { BackButton } from "./BackButton.tsx";
import { ConfirmDialog, DialogError } from "./dialogParts.tsx";
import { FilePreview } from "./FilePreview.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { InlineAlert } from "./InlineAlert.tsx";
import { InlineEditTitle } from "./InlineEditTitle.tsx";
import { Modal } from "./Modal.tsx";
import { SpaceCanvasView } from "./SpaceCanvasView.tsx";
import { SpaceFloatingChat } from "./SpaceFloatingChat.tsx";
import { SurfaceContext, type SurfaceContextValue } from "./surface/context.tsx";
import { SurfaceView } from "./surface/SurfaceView.tsx";
import { Tip } from "./Tip.tsx";
import { WorkspaceHeader } from "./WorkspaceHeader.tsx";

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

/** Whether one answer about a Space is as new as another. Renaming or pinning changes only `updatedAt`. */
const isAtLeast = ({ space: a }: SpaceDetail, { space: b }: SpaceDetail) =>
  a.revision > b.revision || (a.revision === b.revision && a.updatedAt >= b.updatedAt);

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

  const [historyOpen, setHistoryOpen] = useState(false);
  const [inspectRev, setInspectRev] = useState<SpaceRevision | null>(null);
  const [restoringRev, setRestoringRev] = useState<number | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [accessOpen, setAccessOpen] = useState(false);
  const [accessEntries, setAccessEntries] = useState<SpaceAccessEntry[] | null>(null);
  const [accessBusy, setAccessBusy] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);

  const [feedsOpen, setFeedsOpen] = useState(false);
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [connectorTools, setConnectorTools] = useState<ConnectorToolsResponse["tools"]>([]);
  const [feedMode, setFeedMode] = useState<SpaceFeedSourceKind>("connector_tool");
  const [feedConnectorId, setFeedConnectorId] = useState("");
  const [feedTool, setFeedTool] = useState("");
  const [feedTargetPath, setFeedTargetPath] = useState("/feed");
  const [feedIntervalSec, setFeedIntervalSec] = useState("900");
  const [feedPrompt, setFeedPrompt] = useState("");
  const [feedAgentId, setFeedAgentId] = useState("");
  const [feedBusy, setFeedBusy] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedRowBusy, setFeedRowBusy] = useState<string | null>(null);
  const [feedRowError, setFeedRowError] = useState<{ id: string; text: string } | null>(null);

  const [sourceOpen, setSourceOpen] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);
  const [cdnBusy, setCdnBusy] = useState(false);
  const [previewFile, setPreviewFile] = useState<Attachment | null>(null);

  const [metaOpen, setMetaOpen] = useState(false);
  const [descDraft, setDescDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [agentDraft, setAgentDraft] = useState("");
  const [pinnedDraft, setPinnedDraft] = useState(false);
  const [allowCdnDraft, setAllowCdnDraft] = useState(false);
  const [pinDaysDraft, setPinDaysDraft] = useState<number[]>([]);
  const [pinStartTimeDraft, setPinStartTimeDraft] = useState("");
  const [pinEndTimeDraft, setPinEndTimeDraft] = useState("");
  const [pinStartDateDraft, setPinStartDateDraft] = useState("");
  const [pinEndDateDraft, setPinEndDateDraft] = useState("");
  const [metaBusy, setMetaBusy] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  const [trashConfirm, setTrashConfirm] = useState(false);
  const [trashBusy, setTrashBusy] = useState(false);

  const [chatSessionId, setChatSessionId] = useState<string | null>(null);

  const metaDescId = useId();
  const metaAgentId = useId();
  const metaPinnedId = useId();
  const metaCdnId = useId();
  const metaStartTimeId = useId();
  const metaEndTimeId = useId();
  const metaStartDateId = useId();
  const metaEndDateId = useId();
  const feedPromptId = useId();

  const detailRef = useRef<SpaceDetail | null>(null);
  detailRef.current = detail;
  const loadSeq = useRef(0);

  /** Takes an answer from the server, unless the one on screen is newer: answers can arrive out of order. */
  const show = useCallback((next: SpaceDetail) => {
    if (detailRef.current && !isAtLeast(next, detailRef.current)) return;
    detailRef.current = next;
    setDetail(next);
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const before = detailRef.current;
    setError(null);
    try {
      const { space: next } = await api.getSpace(spaceId);
      if (seq !== loadSeq.current) return;
      // Nothing else arrived meanwhile: take it as it is, even an older revision (a restored backup).
      if (detailRef.current === before) detailRef.current = null;
      show(next);
      if (next.space.pairedSessionId || next.space.pairedAgentId !== before?.space.pairedAgentId)
        setChatSessionId(next.space.pairedSessionId);
    } catch (e) {
      if (seq === loadSeq.current) setError(describeError(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [api, spaceId, show]);

  useEffect(() => {
    setLoading(true);
    setChatSessionId(null);
    void load();
  }, [load]);

  useEffect(() => {
    if (rev === 0) return;
    if (changedSpaceId && changedSpaceId !== spaceId) return;
    void load();
  }, [rev, changedSpaceId, spaceId, load]);

  const loadAccess = useCallback(async () => {
    setAccessError(null);
    try {
      const res = await api.getSpaceAccess(spaceId);
      setAccessEntries(res.agents);
    } catch (e) {
      setAccessError(describeError(e));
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

  async function saveTitle(next: string) {
    if (!detail) return;
    try {
      const res = await api.updateSpace(detail.space.id, { title: next });
      show(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function togglePinned() {
    if (!detail) return;
    try {
      const res = await api.updateSpace(detail.space.id, { pinned: !detail.space.pinned });
      show(res.space);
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
      show(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  async function markCaughtUp() {
    if (!detail) return;
    try {
      const res = await api.markSpaceViewed(detail.space.id);
      show(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    }
  }

  const edits = useRef(new SpaceEdits());

  /** Saves one direct edit after the ones before it, and returns the Space's new revision. */
  async function saveEdit(op: SpaceDataOp): Promise<number> {
    if (!detail) throw new Error("Space not loaded.");
    const id = detail.space.id;
    try {
      const saved = await edits.current.run(detail.space.revision, op, async (baseRevision) => {
        const { space } = await api.mutateSpace(id, { requestId: newId(), baseRevision, ...op });
        show(space);
        return space.space.revision;
      });
      onSpacesChanged?.();
      return saved;
    } catch (e) {
      if (e instanceof ApiError && e.code === "stale_revision") await load();
      throw e;
    }
  }

  async function handleMutate(op: SpaceDataOp) {
    await saveEdit(op);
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
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            space: { ...prev.space, pairedSessionId: res.sessionId },
          }
        : prev,
    );
    onSpacesChanged?.();
  }

  async function handleCanvasMutate(input: {
    op: SpaceDataOpKind;
    path: string;
    value?: unknown;
    clearPath?: string;
  }): Promise<number> {
    return saveEdit({
      op: input.op,
      path: input.path,
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.clearPath !== undefined ? { clearPath: input.clearPath } : {}),
    });
  }

  async function handleCanvasAction(name: string, context: Record<string, unknown> = {}): Promise<void> {
    if (!detail) return;
    const res = await api.spaceAction(detail.space.id, {
      requestId: newId(),
      revision: detail.space.revision,
      action: {
        version: "1.0",
        action: {
          name,
          surfaceId: detail.space.id,
          sourceComponentId: "canvas",
          timestamp: new Date().toISOString(),
          context,
        },
      },
      dataModel: detail.dataModel,
    });
    setChatSessionId(res.sessionId);
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            space: { ...prev.space, pairedSessionId: res.sessionId },
          }
        : prev,
    );
    onSpacesChanged?.();
  }

  async function allowCanvasCdn() {
    if (!detail) return;
    setCdnBusy(true);
    try {
      const res = await api.updateSpace(detail.space.id, { canvasAllowCdn: true });
      show(res.space);
      onSpacesChanged?.();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCdnBusy(false);
    }
  }

  async function inspectRevision(revRow: SpaceRevision) {
    if (revRow.dataModel) {
      setInspectRev(revRow);
      return;
    }
    setHistoryError(null);
    try {
      const res = await api.getSpaceRevision(spaceId, revRow.revision);
      setInspectRev(res.revision);
    } catch (e) {
      setHistoryError(describeError(e));
    }
  }

  async function restoreRevision(revision: number) {
    if (!detail) return;
    setRestoringRev(revision);
    setHistoryError(null);
    try {
      const res = await api.restoreSpaceRevision(detail.space.id, revision);
      show(res.space);
      setInspectRev(null);
      onSpacesChanged?.();
    } catch (e) {
      setHistoryError(describeError(e));
    } finally {
      setRestoringRev(null);
    }
  }

  async function toggleAgentAccess(entry: SpaceAccessEntry, allow: boolean) {
    if (!detail) return;
    setAccessBusy(entry.agentId);
    setAccessError(null);
    try {
      const res = await api.updateSpaceAccess(detail.space.id, {
        updates: [{ agentId: entry.agentId, allow }],
      });
      setAccessEntries(res.agents);
    } catch (e) {
      setAccessError(describeError(e));
    } finally {
      setAccessBusy(null);
    }
  }

  async function addFeed() {
    if (!detail) return;
    setFeedBusy(true);
    setFeedError(null);
    try {
      const intervalNum = Number.parseInt(feedIntervalSec, 10);
      if (feedMode === "worker_session") {
        const prompt = feedPrompt.trim();
        if (!prompt) {
          setFeedError("Enter a prompt for the agent worker feed.");
          return;
        }
        const rawPath = feedTargetPath.trim();
        const targetPath = !rawPath ? "/" : rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
        await api.createSpaceFeed(detail.space.id, {
          targetPath,
          sourceKind: "worker_session",
          config: {
            prompt,
            ...(feedAgentId ? { agentId: feedAgentId } : {}),
          },
          intervalSec: Number.isFinite(intervalNum) && intervalNum > 0 ? intervalNum : null,
        });
        setFeedPrompt("");
      } else {
        if (!feedConnectorId || !feedTool || !feedTargetPath.trim()) {
          setFeedError("Select a connector tool and target path.");
          return;
        }
        await api.createSpaceFeed(detail.space.id, {
          targetPath: feedTargetPath.trim().startsWith("/") ? feedTargetPath.trim() : `/${feedTargetPath.trim()}`,
          sourceKind: "connector_tool",
          config: { connectorId: feedConnectorId, tool: feedTool, args: {} },
          intervalSec: Number.isFinite(intervalNum) && intervalNum > 0 ? intervalNum : null,
        });
      }
      await load();
    } catch (e) {
      setFeedError(describeError(e));
    } finally {
      setFeedBusy(false);
    }
  }

  function openHistory() {
    setHistoryError(null);
    setHistoryOpen(true);
  }

  /** Refreshes or removes one feed, and says on its row when that did not work. */
  async function onFeed(feedId: string, act: "refresh" | "remove") {
    setFeedRowBusy(feedId);
    setFeedRowError(null);
    try {
      await (act === "refresh" ? api.refreshSpaceFeed(spaceId, feedId) : api.deleteSpaceFeed(spaceId, feedId));
      await load();
    } catch (e) {
      setFeedRowError({ id: feedId, text: describeError(e) });
    } finally {
      setFeedRowBusy(null);
    }
  }

  function buildPinScheduleJsonDraft(): string | null {
    const schedule: SpacePinSchedule = {};
    if (pinDaysDraft.length > 0) schedule.days = [...pinDaysDraft].sort((a, b) => a - b);
    if (pinStartTimeDraft.trim()) schedule.startTime = pinStartTimeDraft.trim();
    if (pinEndTimeDraft.trim()) schedule.endTime = pinEndTimeDraft.trim();
    if (pinStartDateDraft.trim()) schedule.startDate = pinStartDateDraft.trim();
    if (pinEndDateDraft.trim()) schedule.endDate = pinEndDateDraft.trim();
    if (Object.keys(schedule).length === 0) return null;
    return validatePinScheduleJson(JSON.stringify(schedule));
  }

  async function saveMeta() {
    if (!detail) return;
    setMetaBusy(true);
    setMetaError(null);
    try {
      const pinScheduleJson = buildPinScheduleJsonDraft();
      const res = await api.updateSpace(detail.space.id, {
        description: descDraft.trim(),
        tags: tagsDraft,
        pairedAgentId: agentDraft || null,
        pinned: pinnedDraft,
        pinScheduleJson,
        ...(detail.space.viewKind === "canvas" ? { canvasAllowCdn: allowCdnDraft } : {}),
      });
      show(res.space);
      setChatSessionId(res.space.space.pairedSessionId);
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

  const openLibraryFile = useCallback(
    async (fileId: string, versionId: string | null) => {
      if (typeof api.getFile !== "function") {
        navigate(libraryHref(fileId));
        return;
      }
      try {
        const res = await api.getFile(fileId);
        const version = versionId ? res.versions.find((v) => v.versionId === versionId) : res.file.current;
        if (!version) {
          navigate(libraryHref(fileId));
          return;
        }
        setPreviewFile(versionAttachment(version));
      } catch {
        navigate(libraryHref(fileId));
      }
    },
    [api],
  );

  // Read again when the Space changes (the agent may have edited the page too), not each time something here is drawn.
  const revision = detail?.space.revision;
  const loadKnowledgePage = useCallback(
    (pageId: string) => {
      void revision;
      return api.getKnowledgePage(pageId);
    },
    [api, revision],
  );
  const live = detail?.space.status !== "archived";
  const surfaceContext: SurfaceContextValue = {
    mutate: live ? handleMutate : undefined,
    sendAction: live ? handleAction : undefined,
    loadKnowledgePage,
    openFile: (fid, vid) => void openLibraryFile(fid, vid),
    openPage: (pid, anchor) =>
      navigate(anchor ? `${knowledgeHref(pid)}#${encodeURIComponent(anchor)}` : knowledgeHref(pid)),
    openSpace: (sid) => navigate(spaceHref(sid)),
  };

  if (loading && !detail) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">Loading Space…</div>
    );
  }

  if (!detail || !surface) {
    return (
      <div className="flex flex-1 flex-col">
        <WorkspaceHeader
          back={<BackButton label="Back to Spaces" onClick={() => navigate(spaceHref())} />}
          title="Space"
        />
        <div className="p-6">
          <InlineAlert>{error ?? "This Space could not be loaded."}</InlineAlert>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspaceHeader
          back={<BackButton label="Back to Spaces" onClick={() => navigate(spaceHref())} />}
          title={<InlineEditTitle value={detail.space.title} label="Space title" onSave={saveTitle} />}
          meta={
            <>
              <span className="text-xs text-muted-foreground">r{detail.space.revision}</span>
              {detail.space.viewKind === "canvas" && <Badge variant="secondary">Canvas</Badge>}
              {detail.space.viewKind === "canvas" && detail.space.canvasAllowCdn && (
                <Badge variant="outline">CDN</Badge>
              )}
              {detail.space.pinned && detail.space.pinScheduleJson && <Badge variant="outline">Scheduled</Badge>}
              {detail.space.status === "archived" && <Badge variant="secondary">Archived</Badge>}
              {hasOutsideContent && (
                <Tip label="Outside content from web reads or connectors contributed to this Space">
                  <Badge variant="outline">Outside content</Badge>
                </Tip>
              )}
            </>
          }
          actions={
            <>
              <IconButton
                icon="pin"
                label={detail.space.pinned ? "Unpin Space" : "Pin Space"}
                pressed={detail.space.pinned}
                onClick={() => void togglePinned()}
              />

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton icon="more" label="Space options" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem onSelect={() => setAccessOpen(true)}>
                    <Icon name="shield" /> Agent access
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      setFeedError(null);
                      setFeedRowError(null);
                      setFeedsOpen(true);
                    }}
                  >
                    <Icon name="reload" />
                    <span className="flex-1">Feeds</span>
                    {detail.feeds.length > 0 && (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {detail.feeds.length}
                      </Badge>
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={openHistory}>
                    <Icon name="clock" /> Revision history
                  </DropdownMenuItem>
                  {detail.space.viewKind === "canvas" && (
                    <DropdownMenuItem
                      onSelect={() => {
                        setCopiedSource(false);
                        setSourceOpen(true);
                      }}
                    >
                      <Icon name="code" /> Inspect source
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <a
                      href={
                        api.spaceExportUrl?.(detail.space.id, "md") ??
                        `/api/spaces/${encodeURIComponent(detail.space.id)}/export?format=md`
                      }
                      download
                    >
                      <Icon name="download" /> Export Markdown
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <a
                      href={
                        api.spaceExportUrl?.(detail.space.id, "html") ??
                        `/api/spaces/${encodeURIComponent(detail.space.id)}/export?format=html`
                      }
                      download
                    >
                      <Icon name="download" /> Export HTML
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => {
                      const parsed = parsePinSchedule(detail.space.pinScheduleJson);
                      setDescDraft(detail.space.description);
                      setTagsDraft(detail.space.tags);
                      setAgentDraft(detail.space.pairedAgentId ?? "");
                      setPinnedDraft(detail.space.pinned);
                      setAllowCdnDraft(detail.space.canvasAllowCdn);
                      setPinDaysDraft(parsed?.days ?? []);
                      setPinStartTimeDraft(parsed?.startTime ?? "");
                      setPinEndTimeDraft(parsed?.endTime ?? "");
                      setPinStartDateDraft(parsed?.startDate ?? "");
                      setPinEndDateDraft(parsed?.endDate ?? "");
                      setMetaError(null);
                      setMetaOpen(true);
                    }}
                  >
                    <Icon name="edit" /> Details & tags
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void toggleArchive()}>
                    <Icon name="branch" /> {detail.space.status === "archived" ? "Unarchive" : "Archive"}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setTrashConfirm(true)}>
                    <Icon name="trash" /> Move to Trash
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          }
        />

        {error && <InlineAlert className="mx-4 mt-3">{error}</InlineAlert>}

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
              <Button type="button" size="xs" variant="outline" onClick={openHistory}>
                View history
              </Button>
              <Button type="button" size="xs" onClick={() => void markCaughtUp()}>
                Mark caught up
              </Button>
            </div>
          </div>
        )}

        <main className="min-h-0 flex-1 overflow-y-auto px-4 pt-5 pb-24 md:px-6">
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

            {detail.space.viewKind === "canvas" &&
              !detail.space.canvasAllowCdn &&
              detail.space.canvasCdnHosts.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border bg-muted/40 px-3.5 py-2.5 text-xs">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="font-medium text-foreground">
                      External CDN scripts/styles referenced ({detail.space.canvasCdnHosts.join(", ")})
                    </span>
                    <span className="text-muted-foreground">
                      Curated CDN libraries are blocked offline until you allow them for this Space.
                    </span>
                  </div>
                  <Button type="button" size="xs" disabled={cdnBusy} onClick={() => void allowCanvasCdn()}>
                    {cdnBusy ? "Enabling…" : "Allow CDN libraries"}
                  </Button>
                </div>
              )}

            {detail.space.viewKind === "canvas" ? (
              <SpaceCanvasView
                space={detail.space}
                canvasHtml={detail.canvasHtml ?? ""}
                dataModel={detail.dataModel}
                fallback={detail.fallback}
                onMutate={handleCanvasMutate}
                onAction={handleCanvasAction}
                onNavigateSpace={(sid) => navigate(spaceHref(sid))}
                onNavigatePage={(pid) => navigate(knowledgeHref(pid))}
                onOpenFile={(fid, vid) => void openLibraryFile(fid, vid)}
              />
            ) : (
              <SurfaceContext.Provider value={surfaceContext}>
                <SurfaceView surface={surface} hideHeader />
              </SurfaceContext.Provider>
            )}
          </div>
        </main>
      </div>

      <SpaceFloatingChat
        api={api}
        spaceId={detail.space.id}
        spaceTitle={detail.space.title}
        pairedSessionId={chatSessionId ?? detail.space.pairedSessionId}
        agent={pairedAgent ?? undefined}
        createdAt={detail.space.createdAt}
        updatedAt={detail.space.updatedAt}
        onUnauthorized={onUnauthorized}
        onNavigateSession={onNavigateSession}
        onSessionCreated={(sid, aid) => {
          setChatSessionId(sid);
          setDetail((prev) =>
            prev
              ? {
                  ...prev,
                  space: { ...prev.space, pairedSessionId: sid, pairedAgentId: aid },
                }
              : prev,
          );
          onSpacesChanged?.();
        }}
      />

      <Modal
        open={accessOpen}
        title="Agent access"
        description="Choose which scoped agents can see this Space. Change Off / Read / Read & write in Agent Settings."
        onClose={() => setAccessOpen(false)}
        footer={
          <Button type="button" variant="outline" onClick={() => setAccessOpen(false)}>
            Done
          </Button>
        }
      >
        {accessError && <DialogError>{accessError}</DialogError>}
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {(accessEntries ?? []).map((entry) => {
            const disabled = entry.capability === "off" || entry.scopeMode === "all" || accessBusy === entry.agentId;
            return (
              <li
                key={entry.agentId}
                className="flex items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-sm"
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
      </Modal>

      <Modal
        open={feedsOpen}
        title="Space Feeds"
        description="Connect a read-only connector tool (zero LLM) or an agent worker prompt on a recurring schedule."
        onClose={() => setFeedsOpen(false)}
        bodyClassName="flex flex-col gap-3"
        footer={
          <Button type="button" variant="outline" onClick={() => setFeedsOpen(false)}>
            Done
          </Button>
        }
      >
        {detail.feeds.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">No feeds attached yet.</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {detail.feeds.map((f) => (
              <li key={f.id} className="flex flex-col gap-1.5 rounded-2xl border p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono font-medium">{f.targetPath}</code>
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline">{f.sourceKind === "worker_session" ? "Agent worker" : "Connector"}</Badge>
                    <Badge variant={f.status === "error" ? "destructive" : "secondary"}>{f.status}</Badge>
                  </div>
                </div>
                <span className="text-muted-foreground">
                  {f.sourceKind === "worker_session"
                    ? (f.config.prompt ?? "Agent worker")
                    : (f.config.tool ?? f.sourceKind)}
                  {f.intervalSec ? ` · every ${f.intervalSec}s` : " · manual"}
                  {f.lastSyncedAt ? ` · synced ${ago(f.lastSyncedAt)}` : ""}
                </span>
                {f.lastError && <span className="text-destructive">{f.lastError}</span>}
                <div className="flex items-center gap-1.5 pt-0.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={feedRowBusy === f.id}
                    onClick={() => void onFeed(f.id, "refresh")}
                  >
                    Refresh
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={feedRowBusy === f.id}
                    onClick={() => void onFeed(f.id, "remove")}
                  >
                    Remove
                  </Button>
                </div>
                {feedRowError?.id === f.id && <DialogError>{feedRowError.text}</DialogError>}
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-col gap-2 border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">Add feed</span>
            <div className="flex gap-1">
              <Button
                type="button"
                size="xs"
                variant={feedMode === "connector_tool" ? "secondary" : "ghost"}
                onClick={() => {
                  setFeedMode("connector_tool");
                  setFeedTargetPath((p) => (p === "/" ? "/feed" : p));
                  setFeedError(null);
                }}
              >
                Connector tool
              </Button>
              <Button
                type="button"
                size="xs"
                variant={feedMode === "worker_session" ? "secondary" : "ghost"}
                onClick={() => {
                  setFeedMode("worker_session");
                  setFeedTargetPath((p) => (p === "/feed" ? "/" : p));
                  if (Number.parseInt(feedIntervalSec, 10) < 300) setFeedIntervalSec("900");
                  setFeedError(null);
                }}
              >
                Agent worker
              </Button>
            </div>
          </div>

          {feedMode === "worker_session" ? (
            <>
              <Label htmlFor={feedPromptId} className="text-xs">
                Worker prompt
              </Label>
              <Textarea
                id={feedPromptId}
                rows={2}
                placeholder="e.g. Check open PRs and update the status summary."
                value={feedPrompt}
                onChange={(e) => setFeedPrompt(e.target.value)}
              />
              <NativeSelect
                aria-label="Worker agent"
                value={feedAgentId}
                onChange={(e) => setFeedAgentId(e.target.value)}
              >
                <NativeSelectOption value="">
                  Paired agent (
                  {agents.find((a) => a.id === (detail.space.pairedAgentId ?? defaultAgentId))?.name ?? "Default"})
                </NativeSelectOption>
                {agents.map((a) => (
                  <NativeSelectOption key={a.id} value={a.id}>
                    {a.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <div className="flex gap-2">
                <Input
                  aria-label="Target path"
                  className="h-8 text-xs"
                  placeholder="/"
                  value={feedTargetPath}
                  onChange={(e) => setFeedTargetPath(e.target.value)}
                />
                <Input
                  aria-label="Interval seconds (min 300)"
                  className="h-8 w-28 text-xs"
                  placeholder="900"
                  value={feedIntervalSec}
                  onChange={(e) => setFeedIntervalSec(e.target.value)}
                />
              </div>
              <Button type="button" size="sm" disabled={feedBusy || !feedPrompt.trim()} onClick={() => void addFeed()}>
                {feedBusy ? "Adding…" : "Add agent worker feed"}
              </Button>
            </>
          ) : connectors.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">
              No MCP connectors configured. Use Agent worker above or add a connector in Settings.
            </p>
          ) : (
            <>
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
              <NativeSelect aria-label="Feed tool" value={feedTool} onChange={(e) => setFeedTool(e.target.value)}>
                {connectorTools.map((t) => (
                  <NativeSelectOption key={t.name} value={t.name}>
                    {t.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <div className="flex gap-2">
                <Input
                  aria-label="Target path"
                  className="h-8 text-xs"
                  placeholder="/feed"
                  value={feedTargetPath}
                  onChange={(e) => setFeedTargetPath(e.target.value)}
                />
                <Input
                  aria-label="Interval seconds"
                  className="h-8 w-24 text-xs"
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
            </>
          )}
          {feedError && <DialogError>{feedError}</DialogError>}
        </div>
      </Modal>

      <Modal
        open={historyOpen}
        title="Revision history"
        description="Restore any prior snapshot as a new forward revision."
        onClose={() => setHistoryOpen(false)}
        bodyClassName="flex flex-col gap-3"
        footer={
          <Button type="button" variant="outline" onClick={() => setHistoryOpen(false)}>
            Close
          </Button>
        }
      >
        {historyError && <DialogError>{historyError}</DialogError>}
        <div className="flex flex-col gap-3">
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
                    <code key={p} className="rounded-2xl bg-muted px-1.5 py-0.5 text-[11px]">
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
          <div className="flex max-h-48 shrink-0 flex-col gap-1.5 overflow-auto rounded-2xl border bg-muted/40 p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold">Snapshot r{inspectRev.revision}</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => setInspectRev(null)}>
                Close
              </Button>
            </div>
            <pre className="m-0 overflow-x-auto font-mono text-[11px]">
              {JSON.stringify(inspectRev.dataModel ?? {}, null, 2)}
            </pre>
            {inspectRev.canvasHtml && (
              <div className="flex flex-col gap-1 border-t pt-2">
                <span className="font-medium text-muted-foreground">Canvas HTML</span>
                <pre className="m-0 max-h-40 overflow-auto font-mono text-[11px]">{inspectRev.canvasHtml}</pre>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={sourceOpen}
        title="Canvas source"
        description="Read-only HTML/CSS/JS source rendered inside the Space sandbox."
        onClose={() => setSourceOpen(false)}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(detail.canvasHtml ?? "").then(() => setCopiedSource(true));
                }
              }}
            >
              <Icon name={copiedSource ? "check" : "copy"} /> {copiedSource ? "Copied" : "Copy HTML"}
            </Button>
            <Button type="button" onClick={() => setSourceOpen(false)}>
              Close
            </Button>
          </>
        }
      >
        <pre className="overflow-auto rounded-2xl border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-all">
          <code>{detail.canvasHtml ?? ""}</code>
        </pre>
      </Modal>

      <Modal
        open={metaOpen}
        title="Space details"
        busy={metaBusy}
        onClose={() => setMetaOpen(false)}
        bodyClassName="flex flex-col gap-3"
        footer={
          <>
            <Button type="button" variant="outline" disabled={metaBusy} onClick={() => setMetaOpen(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={metaBusy} onClick={() => void saveMeta()}>
              {metaBusy ? "Saving…" : "Save"}
            </Button>
          </>
        }
      >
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
        <div className="flex items-center gap-2 pt-1">
          <Checkbox
            id={metaPinnedId}
            checked={pinnedDraft}
            onCheckedChange={(checked) => setPinnedDraft(Boolean(checked))}
          />
          <label htmlFor={metaPinnedId} className="text-xs font-medium text-foreground">
            Pin in sidebar
          </label>
        </div>
        <div className="flex flex-col gap-2 rounded-2xl border bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Pin schedule (optional)</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setPinDaysDraft([]);
                setPinStartTimeDraft("");
                setPinEndTimeDraft("");
                setPinStartDateDraft("");
                setPinEndDateDraft("");
              }}
            >
              Clear schedule
            </Button>
          </div>
          <div className="flex flex-wrap gap-1">
            {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => {
              const active = pinDaysDraft.includes(day);
              return (
                <Button
                  key={label}
                  type="button"
                  size="xs"
                  variant={active ? "secondary" : "outline"}
                  aria-pressed={active}
                  onClick={() =>
                    setPinDaysDraft((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]))
                  }
                >
                  {label}
                </Button>
              );
            })}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Field>
              <Label htmlFor={metaStartTimeId} className="text-[11px]">
                Start time
              </Label>
              <Input
                id={metaStartTimeId}
                type="time"
                className="h-8 text-xs"
                value={pinStartTimeDraft}
                onChange={(e) => setPinStartTimeDraft(e.target.value)}
              />
            </Field>
            <Field>
              <Label htmlFor={metaEndTimeId} className="text-[11px]">
                End time
              </Label>
              <Input
                id={metaEndTimeId}
                type="time"
                className="h-8 text-xs"
                value={pinEndTimeDraft}
                onChange={(e) => setPinEndTimeDraft(e.target.value)}
              />
            </Field>
            <Field>
              <Label htmlFor={metaStartDateId} className="text-[11px]">
                Start date
              </Label>
              <Input
                id={metaStartDateId}
                type="date"
                className="h-8 text-xs"
                value={pinStartDateDraft}
                onChange={(e) => setPinStartDateDraft(e.target.value)}
              />
            </Field>
            <Field>
              <Label htmlFor={metaEndDateId} className="text-[11px]">
                End date
              </Label>
              <Input
                id={metaEndDateId}
                type="date"
                className="h-8 text-xs"
                value={pinEndDateDraft}
                onChange={(e) => setPinEndDateDraft(e.target.value)}
              />
            </Field>
          </div>
        </div>
        {detail.space.viewKind === "canvas" && (
          <div className="flex items-center gap-2 pt-1">
            <Checkbox
              id={metaCdnId}
              checked={allowCdnDraft}
              onCheckedChange={(checked) => setAllowCdnDraft(Boolean(checked))}
            />
            <label htmlFor={metaCdnId} className="text-xs text-foreground">
              Allow curated CDN libraries (jsdelivr, unpkg, esm.sh, cdnjs)
            </label>
          </div>
        )}
        {metaError && <DialogError>{metaError}</DialogError>}
      </Modal>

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

      {previewFile && <FilePreview file={previewFile} onClose={() => setPreviewFile(null)} />}
    </div>
  );
}
