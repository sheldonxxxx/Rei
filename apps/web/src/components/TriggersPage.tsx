import type { Agent, EventSourceView, Trigger } from "@rei/protocol";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Empty, EmptyDescription } from "@/components/primitives/empty.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/primitives/popover.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/primitives/tabs.tsx";
import type { Api } from "../api/client.ts";
import { describeSetupError } from "../api/client.ts";
import { navigate, TRIGGERS_PATH, triggerHref } from "../lib/route.ts";
import { formatWhen } from "../lib/time.ts";
import {
  countTriggerStatuses,
  DEFAULT_TRIGGER_FILTERS,
  filterTriggers,
  formatNextRun,
  groupTriggersByStatus,
  needsAttention,
  runStatusText,
  sortTriggers,
  statusChip,
  TRIGGER_BADGE_VARIANT,
  type TriggerActionFilter,
  type TriggerFilters,
  type TriggerSort,
  type TriggerStartFilter,
  type TriggerStatusFilter,
} from "../lib/triggers.ts";
import { useNow } from "../lib/useNow.ts";
import { Icon } from "./Icon.tsx";
import { PageShell } from "./PageShell.tsx";
import { TriggerDetail } from "./TriggerDetail.tsx";
import { TriggerForm } from "./TriggerForm.tsx";

interface Props {
  api: Api;
  agents: Agent[];
  /** The open trigger; null shows the list. */
  id: string | null;
  /** From the global stream: rises when a trigger or its runs changed. */
  rev: number;
  /** After a trigger is deleted: the list. */
  onClosed: () => void;
}

type TriggersTab = "triggers" | "sources";

const ACTION_FILTER_LABEL: Record<Exclude<TriggerActionFilter, "">, string> = {
  prompt: "Prompt",
  skill: "Skill",
  notify: "Message",
};

const START_FILTER_LABEL: Record<Exclude<TriggerStartFilter, "">, string> = {
  schedule: "Scheduled",
  event: "Event-driven",
};

/** The Triggers page: what runs on its own, and a trigger's settings and run history. */
export function TriggersPage({ api, agents, id, rev, onClosed }: Props) {
  // Keep list view state here so returning from a trigger detail view preserves search, filters, sort and tab.
  const [tab, setTab] = useState<TriggersTab>("triggers");
  const [filters, setFilters] = useState<TriggerFilters>(DEFAULT_TRIGGER_FILTERS);
  const [doneExpanded, setDoneExpanded] = useState(false);

  if (id)
    return (
      <TriggerDetail
        key={id}
        api={api}
        agents={agents}
        id={id}
        rev={rev}
        onBack={() => navigate(TRIGGERS_PATH)}
        onDeleted={onClosed}
      />
    );
  return (
    <TriggerList
      api={api}
      agents={agents}
      rev={rev}
      tab={tab}
      onTabChange={setTab}
      filters={filters}
      onFiltersChange={setFilters}
      doneExpanded={doneExpanded}
      onToggleDone={() => setDoneExpanded((v) => !v)}
    />
  );
}

interface TriggerListProps {
  api: Api;
  agents: Agent[];
  rev: number;
  tab: TriggersTab;
  onTabChange: (tab: TriggersTab) => void;
  filters: TriggerFilters;
  onFiltersChange: React.Dispatch<React.SetStateAction<TriggerFilters>>;
  doneExpanded: boolean;
  onToggleDone: () => void;
}

function TriggerList({
  api,
  agents,
  rev,
  tab,
  onTabChange,
  filters,
  onFiltersChange,
  doneExpanded,
  onToggleDone,
}: TriggerListProps) {
  const [creating, setCreating] = useState(false);
  const [triggers, setTriggers] = useState<Trigger[] | null>(null);
  const [sources, setSources] = useState<EventSourceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const ids = useId();

  const load = useCallback(() => {
    // The sources are a side list: when they cannot be read the triggers still show.
    Promise.resolve()
      .then(() => api.getEventSources())
      .then(
        (r) => setSources(r.sources),
        () => setSources([]),
      );
    api.getTriggers().then(
      (r) => {
        setTriggers(r.triggers);
        setError(null);
      },
      (e) => setError(describeSetupError(e)),
    );
  }, [api]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rev is the stream refresh signal; changing it refetches triggers.
  useEffect(() => {
    load();
  }, [load, rev]);

  const agentNames = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);

  const sourceOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sources) map.set(s.id, s.name === s.id ? s.name : `${s.name} (${s.id})`);
    for (const t of triggers ?? []) {
      if (t.start.kind === "event" && !map.has(t.start.source)) map.set(t.start.source, t.start.source);
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [sources, triggers]);

  const triggerCountBySource = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of triggers ?? []) {
      if (t.start.kind === "event") counts.set(t.start.source, (counts.get(t.start.source) ?? 0) + 1);
    }
    return counts;
  }, [triggers]);

  const setFilter = (patch: Partial<TriggerFilters>) => onFiltersChange((cur) => ({ ...cur, ...patch }));
  const resetFilters = () =>
    onFiltersChange((cur) => ({
      ...DEFAULT_TRIGGER_FILTERS,
      sort: cur.sort,
    }));
  const resetAllFilters = () => onFiltersChange(DEFAULT_TRIGGER_FILTERS);

  const facetedBase = useMemo(
    () => (triggers ? filterTriggers(triggers, { ...filters, status: "all" }, agentNames) : []),
    [triggers, filters, agentNames],
  );
  const statusCounts = useMemo(() => countTriggerStatuses(facetedBase), [facetedBase]);
  const visible = useMemo(() => {
    if (!triggers) return [];
    const filtered = filterTriggers(triggers, filters, agentNames);
    return sortTriggers(filtered, filters.sort);
  }, [triggers, filters, agentNames]);

  const groups = useMemo(() => groupTriggersByStatus(visible), [visible]);
  const showStatusStrip =
    [statusCounts.attention, statusCounts.active, statusCounts.paused, statusCounts.done].filter((n) => n > 0).length >=
      2 || filters.status !== "all";
  const isGrouped =
    filters.sort === "status" && filters.status === "all" && filters.query.trim() === "" && groups.length > 1;

  const popoverFilterCount = [filters.start, filters.action, filters.agentId, filters.source].filter(Boolean).length;
  const hasAnyFilter = filters.query.trim() !== "" || filters.status !== "all" || popoverFilterCount > 0;

  const activeChips: { key: string; label: string; clear: () => void }[] = [];
  if (filters.start) {
    activeChips.push({
      key: "start",
      label: START_FILTER_LABEL[filters.start],
      clear: () => setFilter({ start: "" }),
    });
  }
  if (filters.action) {
    activeChips.push({
      key: "action",
      label: `Action: ${ACTION_FILTER_LABEL[filters.action]}`,
      clear: () => setFilter({ action: "" }),
    });
  }
  if (filters.agentId) {
    const name = agentNames.get(filters.agentId) ?? filters.agentId;
    activeChips.push({
      key: "agent",
      label: `Agent: ${name}`,
      clear: () => setFilter({ agentId: "" }),
    });
  }
  if (filters.source) {
    const srcLabel = sources.find((s) => s.id === filters.source)?.name ?? filters.source;
    activeChips.push({
      key: "source",
      label: `Source: ${srcLabel}`,
      clear: () => setFilter({ source: "" }),
    });
  }

  if (creating && agents.length > 0) {
    return (
      <PageShell title="New trigger" className="triggers-page">
        <TriggerForm
          api={api}
          agents={agents}
          sources={sources}
          onCancel={() => setCreating(false)}
          onSaved={(trigger) => navigate(triggerHref(trigger.id))}
        />
      </PageShell>
    );
  }

  const effectiveTab: TriggersTab = sources.length > 0 ? tab : "triggers";

  const triggersBody = (
    <>
      {error && (
        <div
          role="alert"
          className="form-error m-0 flex items-center justify-between gap-2 rounded-2xl bg-destructive/10 px-3 py-2.5 text-sm text-destructive [overflow-wrap:anywhere]"
        >
          <span>{error}</span>
          <Button variant="ghost" size="sm" type="button" onClick={load}>
            Try again
          </Button>
        </div>
      )}
      {!triggers && !error && <span className="spinner" role="status" aria-label="Loading" />}
      {triggers && triggers.length === 0 && (
        <Empty className="page-empty border px-5 py-8">
          <EmptyDescription>No triggers yet.</EmptyDescription>
        </Empty>
      )}
      {triggers && triggers.length > 0 && (
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="relative min-w-40 flex-1">
                <Icon
                  name="search"
                  size={15}
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="Search triggers"
                  placeholder="Search triggers…"
                  value={filters.query}
                  onChange={(e) => setFilter({ query: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && filters.query !== "") {
                      e.preventDefault();
                      e.stopPropagation();
                      setFilter({ query: "" });
                    }
                  }}
                  className="h-8 pr-8 pl-8 text-sm [&::-webkit-search-cancel-button]:hidden"
                />
                {filters.query !== "" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Clear search"
                    className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground"
                    onClick={() => setFilter({ query: "" })}
                  >
                    <Icon name="close" size={14} />
                  </Button>
                )}
              </div>

              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant={popoverFilterCount > 0 ? "secondary" : "outline"}
                    size="icon-sm"
                    aria-label="Filters"
                    title="Filters"
                    className="relative"
                  >
                    <Icon name="filter" size={16} />
                    {popoverFilterCount > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-primary"
                      />
                    )}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-64 gap-3">
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${ids}-filter-start`} className="text-xs font-medium text-muted-foreground">
                      Starts
                    </Label>
                    <NativeSelect
                      id={`${ids}-filter-start`}
                      size="sm"
                      className="w-full"
                      aria-label="Filter by start type"
                      value={filters.start}
                      onChange={(e) => setFilter({ start: e.target.value as TriggerStartFilter })}
                    >
                      <option value="">All</option>
                      <option value="schedule">On a schedule</option>
                      <option value="event">When an event arrives</option>
                    </NativeSelect>
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor={`${ids}-filter-action`} className="text-xs font-medium text-muted-foreground">
                      Action
                    </Label>
                    <NativeSelect
                      id={`${ids}-filter-action`}
                      size="sm"
                      className="w-full"
                      aria-label="Filter by action"
                      value={filters.action}
                      onChange={(e) => setFilter({ action: e.target.value as TriggerActionFilter })}
                    >
                      <option value="">All actions</option>
                      <option value="prompt">Prompt</option>
                      <option value="skill">Skill</option>
                      <option value="notify">Message</option>
                    </NativeSelect>
                  </div>
                  {agents.length > 1 && (
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${ids}-filter-agent`} className="text-xs font-medium text-muted-foreground">
                        Agent
                      </Label>
                      <NativeSelect
                        id={`${ids}-filter-agent`}
                        size="sm"
                        className="w-full"
                        aria-label="Filter by agent"
                        value={filters.agentId}
                        onChange={(e) => setFilter({ agentId: e.target.value })}
                      >
                        <option value="">All agents</option>
                        {agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                  {sourceOptions.length > 0 && (
                    <div className="grid gap-1.5">
                      <Label htmlFor={`${ids}-filter-source`} className="text-xs font-medium text-muted-foreground">
                        Event source
                      </Label>
                      <NativeSelect
                        id={`${ids}-filter-source`}
                        size="sm"
                        className="w-full"
                        aria-label="Filter by event source"
                        value={filters.source}
                        onChange={(e) => setFilter({ source: e.target.value })}
                      >
                        <option value="">All sources</option>
                        {sourceOptions.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                  {hasAnyFilter && (
                    <Button type="button" variant="outline" size="sm" onClick={resetAllFilters}>
                      Reset filters
                    </Button>
                  )}
                </PopoverContent>
              </Popover>

              <NativeSelect
                size="sm"
                aria-label="Sort triggers"
                className="w-auto"
                value={filters.sort}
                onChange={(e) => setFilter({ sort: e.target.value as TriggerSort })}
              >
                <option value="status">Sort: Status</option>
                <option value="next">Sort: Next run</option>
                <option value="last">Sort: Last run</option>
                <option value="name">Sort: Name</option>
                <option value="updated">Sort: Recently updated</option>
              </NativeSelect>
            </div>

            {showStatusStrip && (
              <fieldset aria-label="Filter by status" className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0">
                <StatusPill
                  label="All"
                  count={statusCounts.all}
                  active={filters.status === "all"}
                  onClick={() => setFilter({ status: "all" })}
                />
                {(statusCounts.attention > 0 || filters.status === "attention") && (
                  <StatusPill
                    label="Needs attention"
                    count={statusCounts.attention}
                    active={filters.status === "attention"}
                    tone="attention"
                    onClick={() => setFilter({ status: "attention" })}
                  />
                )}
                {(statusCounts.active > 0 || filters.status === "active") && (
                  <StatusPill
                    label="Active"
                    count={statusCounts.active}
                    active={filters.status === "active"}
                    onClick={() => setFilter({ status: "active" })}
                  />
                )}
                {(statusCounts.paused > 0 || filters.status === "paused") && (
                  <StatusPill
                    label="Paused"
                    count={statusCounts.paused}
                    active={filters.status === "paused"}
                    onClick={() => setFilter({ status: "paused" })}
                  />
                )}
                {(statusCounts.done > 0 || filters.status === "done") && (
                  <StatusPill
                    label="Done"
                    count={statusCounts.done}
                    active={filters.status === "done"}
                    onClick={() => setFilter({ status: "done" })}
                  />
                )}
              </fieldset>
            )}

            {activeChips.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {activeChips.map((chip) => (
                  <Button
                    key={chip.key}
                    type="button"
                    variant="secondary"
                    size="xs"
                    className="gap-1 rounded-full"
                    aria-label={`Remove ${chip.label} filter`}
                    onClick={chip.clear}
                  >
                    {chip.label}
                    <Icon name="close" size={12} />
                  </Button>
                ))}
                {(activeChips.length > 1 || filters.query.trim() !== "") && (
                  <Button type="button" variant="ghost" size="xs" onClick={resetFilters}>
                    Clear all
                  </Button>
                )}
              </div>
            )}
          </div>

          {hasAnyFilter && visible.length > 0 && (
            <p className="m-0 text-xs text-muted-foreground tabular-nums">
              Showing {visible.length} of {triggers.length} {triggers.length === 1 ? "trigger" : "triggers"}
            </p>
          )}

          {visible.length === 0 ? (
            <Empty className="page-empty border px-5 py-8">
              <EmptyDescription>No triggers match your filters.</EmptyDescription>
              <Button variant="outline" size="sm" type="button" onClick={resetAllFilters}>
                Reset filters
              </Button>
            </Empty>
          ) : isGrouped ? (
            <div className="flex min-w-0 flex-col gap-5">
              {groups.map((group) => {
                const headingId = `${ids}-group-${group.id}`;
                const collapsibleDone = group.id === "done" && groups.some((g) => g.id !== "done");
                const isAttention = group.id === "attention";
                return (
                  <section key={group.id} className="flex min-w-0 flex-col gap-2" aria-labelledby={headingId}>
                    {collapsibleDone ? (
                      <button
                        id={headingId}
                        type="button"
                        aria-expanded={doneExpanded}
                        onClick={onToggleDone}
                        className="flex w-fit items-center gap-1.5 rounded-lg py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                      >
                        <Icon name={doneExpanded ? "chevron" : "forward"} size={14} />
                        <span>{group.label}</span>
                        <span className="tabular-nums">{group.triggers.length}</span>
                      </button>
                    ) : (
                      <h4
                        id={headingId}
                        className={`m-0 flex items-center gap-2 text-xs font-medium ${
                          isAttention ? "text-attention-text" : "text-muted-foreground"
                        }`}
                      >
                        <span>{group.label}</span>
                        <span className="tabular-nums">{group.triggers.length}</span>
                      </h4>
                    )}
                    {(!collapsibleDone || doneExpanded) && (
                      <TriggerRowList
                        triggers={group.triggers}
                        label={`${group.label} triggers`}
                        agents={agents}
                        agentNames={agentNames}
                        now={now}
                        attentionBorder={isAttention}
                      />
                    )}
                  </section>
                );
              })}
            </div>
          ) : (
            <TriggerRowList
              triggers={visible}
              label="Triggers"
              agents={agents}
              agentNames={agentNames}
              now={now}
              attentionBorder={false}
            />
          )}
        </div>
      )}
    </>
  );

  return (
    <PageShell
      title="Triggers"
      className="triggers-page"
      actions={
        <Button size="sm" type="button" disabled={agents.length === 0} onClick={() => setCreating(true)}>
          <Icon name="plus" size={16} />
          New trigger
        </Button>
      }
    >
      {sources.length > 0 ? (
        <Tabs value={effectiveTab} onValueChange={(v) => onTabChange(v as TriggersTab)}>
          <TabsList>
            <TabsTrigger value="triggers">
              Triggers
              <span className="text-xs text-muted-foreground tabular-nums">{triggers ? triggers.length : 0}</span>
            </TabsTrigger>
            <TabsTrigger value="sources">
              Event sources
              <span className="text-xs text-muted-foreground tabular-nums">{sources.length}</span>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="triggers" className="flex min-w-0 flex-col gap-4 pt-2">
            {triggersBody}
          </TabsContent>
          <TabsContent value="sources" className="flex min-w-0 flex-col gap-3 pt-2">
            <EventSourceList
              sources={sources}
              triggerCountBySource={triggerCountBySource}
              now={now}
              onFilterSource={(sourceId) => {
                onFiltersChange((cur) => ({ ...cur, source: sourceId, status: "all" as TriggerStatusFilter }));
                onTabChange("triggers");
              }}
            />
          </TabsContent>
        </Tabs>
      ) : (
        triggersBody
      )}
    </PageShell>
  );
}

function StatusPill({
  label,
  count,
  active,
  tone = "default",
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  tone?: "default" | "attention";
  onClick: () => void;
}) {
  const className =
    tone === "attention"
      ? active
        ? "bg-attention-soft text-attention-text hover:bg-attention-soft/80"
        : "text-attention-text hover:bg-attention-soft/60"
      : active
        ? "bg-accent text-accent-foreground"
        : "text-muted-foreground";
  return (
    <Button
      type="button"
      size="xs"
      variant={active ? "secondary" : "ghost"}
      aria-pressed={active}
      className={className}
      onClick={onClick}
    >
      <span>{label}</span>
      <span className="tabular-nums opacity-75">{count}</span>
    </Button>
  );
}

function TriggerRowList({
  triggers,
  label,
  agents,
  agentNames,
  now,
  attentionBorder,
}: {
  triggers: Trigger[];
  label: string;
  agents: Agent[];
  agentNames: ReadonlyMap<string, string>;
  now: number;
  attentionBorder: boolean;
}) {
  return (
    <ul
      className={`cfg-list m-0 flex min-w-0 list-none flex-col divide-y divide-border overflow-hidden rounded-2xl border p-0 ${
        attentionBorder ? "border-attention-border/40" : ""
      }`}
      aria-label={label}
    >
      {triggers.map((t) => (
        <li key={t.id}>
          <TriggerRow trigger={t} agentName={agents.length > 1 ? agentNames.get(t.agentId) : undefined} now={now} />
        </li>
      ))}
    </ul>
  );
}

/** The senders that may start triggers: read-only here; they are made and rotated with `./rei sources`. */
function EventSourceList({
  sources,
  triggerCountBySource,
  now,
  onFilterSource,
}: {
  sources: EventSourceView[];
  triggerCountBySource: ReadonlyMap<string, number>;
  now: number;
  onFilterSource: (sourceId: string) => void;
}) {
  return (
    <section className="cfg-section flex min-w-0 flex-col gap-3" aria-label="Event sources">
      <p className="m-0 text-sm text-muted-foreground">
        Read-only here. Add or rotate sources with <code>./rei sources</code>.
      </p>
      <ul
        className="cfg-list m-0 flex min-w-0 list-none flex-col divide-y divide-border overflow-hidden rounded-2xl border p-0"
        aria-label="Event sources"
      >
        {sources.map((s) => {
          const count = triggerCountBySource.get(s.id) ?? 0;
          return (
            <li key={s.id} className="flex min-w-0 flex-col gap-1 px-4 py-3">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                <span className="min-w-0 flex-[1_1_8rem] text-sm font-medium [overflow-wrap:anywhere]">
                  {s.name}
                  {s.name !== s.id && <span className="text-muted-foreground"> ({s.id})</span>}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {count > 0 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground tabular-nums"
                      onClick={() => onFilterSource(s.id)}
                    >
                      {count} {count === 1 ? "trigger" : "triggers"}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">No triggers</span>
                  )}
                  <Badge variant={s.status === "active" ? "success" : "secondary"}>
                    {s.status === "active" ? "Active" : "Disabled"}
                  </Badge>
                </div>
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                <span>
                  {s.lastEventAt === null ? "No events yet" : `Last event: ${formatWhen(s.lastEventAt, now)}`}
                </span>
                {s.types.length > 0 && <span>Types: {s.types.join(", ")}</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function TriggerRow({ trigger: t, agentName, now }: { trigger: Trigger; agentName: string | undefined; now: number }) {
  const chip = statusChip(t);
  const attention = needsAttention(t);
  return (
    <a
      className="cfg-item flex min-w-0 items-center gap-3 px-3.5 py-2.5 text-foreground no-underline transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      href={triggerHref(t.id)}
    >
      <Icon
        name={t.start.kind === "event" ? "zap" : "clock"}
        size={15}
        className={attention ? "shrink-0 text-attention-text" : "shrink-0 text-muted-foreground"}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="cfg-item-top flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="cfg-item-name min-w-0 flex-1 truncate text-sm font-medium">{t.name}</span>
          <span className="flex shrink-0 flex-wrap items-center gap-2">
            {t.nextRunAt !== null && (
              <span className="text-xs text-muted-foreground tabular-nums">
                Next: {formatNextRun(t.nextRunAt, now)}
              </span>
            )}
            {t.start.kind === "event" && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {t.lastEventAt === null ? "No events yet" : `Last event: ${formatWhen(t.lastEventAt, now)}`}
              </span>
            )}
            <Badge variant={TRIGGER_BADGE_VARIANT[chip.tone]}>{chip.label}</Badge>
          </span>
        </span>
        <span className="cfg-item-meta flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span className="min-w-0 max-w-full truncate">{t.startText}</span>
          {t.action.kind === "skill" && <span>Skill: {t.action.skill}</span>}
          {t.lastRun ? (
            <span
              data-tone={t.lastRun.status === "failed" ? "bad" : undefined}
              className={
                t.lastRun.status === "failed"
                  ? "font-medium text-destructive"
                  : t.lastRun.status === "waiting"
                    ? "font-medium text-attention-text"
                    : undefined
              }
            >
              Last: {runStatusText(t.lastRun)} · {formatWhen(t.lastRun.scheduledAt, now)}
            </span>
          ) : (
            <span>Hasn't run yet</span>
          )}
          {agentName && <span>{agentName}</span>}
        </span>
      </span>
      <Icon name="forward" size={15} className="shrink-0 text-muted-foreground" />
    </a>
  );
}
