import type {
  Agent,
  CreateTriggerRequest,
  EventSourceView,
  ReportSetting,
  SkillSummary,
  SpaceSummary,
  Trigger,
  TriggerAction,
  TriggerAllow,
  TriggerStart,
  UpdateTriggerRequest,
} from "@rei/protocol";
import { TRIGGER_LIMITS } from "@rei/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Field } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import { Textarea } from "@/components/primitives/textarea.tsx";
import type { Api } from "../api/client.ts";
import { describeSetupError } from "../api/client.ts";
import { CLASS_LABEL, PROFILE_HELP, PROFILE_LABEL, PROFILES } from "../lib/policy.ts";
import {
  CATCH_UP_LABEL,
  chatListLabel,
  draftFromSchedule,
  LANDING_LABEL,
  OVERLAP_LABEL,
  REPORT_LABEL,
  type ScheduleDraft,
  scheduleFromDraft,
} from "../lib/triggers.ts";
import { useReportUnsaved } from "../lib/unsaved.tsx";
import { NATIVE_CHECK } from "./dialogParts.tsx";
import { Icon } from "./Icon.tsx";
import { InlineAlert } from "./InlineAlert.tsx";
import { ScheduleEditor } from "./ScheduleEditor.tsx";
import { Tip } from "./Tip.tsx";

const KIND_LABEL: Record<TriggerAction["kind"], string> = {
  notify: "Posts a message",
  prompt: "Runs a prompt",
  skill: "Runs a skill",
};

interface Form {
  name: string;
  startKind: Trigger["start"]["kind"];
  schedule: ScheduleDraft;
  /** Event start: the source id and the types, separated by spaces or commas (`*` for every type). */
  source: string;
  types: string;
  kind: TriggerAction["kind"];
  /** The notify message or the prompt (one text for both: switching between them keeps it). */
  text: string;
  /** notify only: ring the user's phone on Android devices with phone ring enabled. */
  ring: boolean;
  skill: string;
  args: string;
  landing: Trigger["landing"];
  report: ReportSetting;
  hideInList: boolean;
  lateness: string;
  catchUp: Trigger["catchUp"];
  overlap: Trigger["overlap"];
  profile: Trigger["profile"];
  allow: Trigger["allow"];
  spaceId: string;
}

function formFromTrigger(t: Trigger): Form {
  const a = t.action;
  return {
    name: t.name,
    startKind: t.start.kind,
    schedule: draftFromSchedule(t.start.kind === "schedule" ? t.start.schedule : null),
    source: t.start.kind === "event" ? t.start.source : "",
    types: t.start.kind === "event" ? t.start.types.join(" ") : "",
    kind: a.kind,
    text: a.kind === "notify" ? a.message : a.kind === "prompt" ? a.prompt : "",
    ring: a.kind === "notify" ? Boolean(a.ring) : false,
    skill: a.kind === "skill" ? a.skill : "",
    args: a.kind === "skill" ? (a.args ?? "") : "",
    landing: t.landing,
    report: t.report,
    hideInList: t.hideInList,
    lateness: String(t.latenessMinutes),
    catchUp: t.catchUp,
    overlap: t.overlap,
    profile: t.profile,
    allow: t.allow,
    spaceId: t.spaceId ?? "",
  };
}

/** A new trigger's runs start on the agent's default level, YOLO included. */
function triggerProfile(agent: Agent | undefined): Trigger["profile"] {
  return agent?.defaultProfile ?? "standard";
}

function newForm(agent: Agent | undefined): Form {
  return {
    name: "",
    startKind: "schedule",
    schedule: draftFromSchedule(null),
    source: "",
    types: "*",
    kind: "prompt",
    text: "",
    ring: false,
    skill: "",
    args: "",
    landing: "new",
    report: "never",
    hideInList: false,
    lateness: "",
    catchUp: "once",
    overlap: "skip",
    profile: triggerProfile(agent),
    allow: [],
    spaceId: "",
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Fields that say one thing together: when either side changed which kind it is, the edited side is kept whole. */
const FIELD_GROUPS: [kind: keyof Form, rest: (keyof Form)[]][] = [
  ["startKind", ["schedule", "source", "types"]],
  ["kind", ["text", "ring", "skill", "args"]],
];
const allowKey = (a: Trigger["allow"][number]): string => `${a.tool}\n${a.destination ?? ""}`;

/** The form after the trigger changed elsewhere (`base` to `next`): the user's own edits stay, the rest follows. */
function mergeForm(form: Form, base: Form, next: Form): Form {
  const merged: Form = { ...next };
  const keep = (key: keyof Form) => Object.assign(merged, { [key]: form[key] });
  for (const key of Object.keys(next) as (keyof Form)[]) if (!same(form[key], base[key])) keep(key);
  for (const [kind, rest] of FIELD_GROUPS) {
    const group = [kind, ...rest];
    if ((form[kind] !== base[kind] || next[kind] !== base[kind]) && group.some((key) => !same(form[key], base[key])))
      group.forEach(keep);
  }
  // The form only removes allowed tools, so an entry added elsewhere stays.
  const left = new Set(form.allow.map(allowKey));
  const removed = new Set(base.allow.map(allowKey).filter((key) => !left.has(key)));
  merged.allow = next.allow.filter((a) => !removed.has(allowKey(a)));
  return merged;
}

function buildSubmission(
  f: Form,
  agentId: string,
  trigger?: Trigger,
): { create: CreateTriggerRequest } | { patch: UpdateTriggerRequest } | { error: string } {
  const patch: UpdateTriggerRequest = {};
  const name = f.name.trim();
  if (!name) return { error: "Give the trigger a name." };
  if (name.length > TRIGGER_LIMITS.nameChars)
    return { error: `The name can be at most ${TRIGGER_LIMITS.nameChars} characters.` };
  if (name !== trigger?.name) patch.name = name;

  let start: TriggerStart;

  if (f.startKind === "event") {
    const source = f.source.trim();
    if (!source) return { error: "Name the event source." };
    const types = [...new Set(f.types.split(/[\s,]+/).filter(Boolean))];
    if (types.length === 0) return { error: "Name at least one event type, or * for every type." };
    if (types.length > TRIGGER_LIMITS.eventTypes)
      return { error: `Listen to at most ${TRIGGER_LIMITS.eventTypes} event types.` };
    start = { kind: "event", source, types };
    if (JSON.stringify(start) !== JSON.stringify(trigger?.start)) patch.start = start;
  } else {
    const now = scheduleFromDraft(f.schedule);
    if ("error" in now) return now;
    start = { kind: "schedule", schedule: now.schedule };
    const previous =
      trigger?.start.kind === "schedule" ? scheduleFromDraft(draftFromSchedule(trigger.start.schedule)) : null;
    if (!previous || !("schedule" in previous) || JSON.stringify(previous.schedule) !== JSON.stringify(now.schedule))
      patch.start = start;
  }

  let action: TriggerAction;
  if (f.kind === "skill") {
    const skill = f.skill.trim();
    if (!skill) return { error: "Choose the skill to run." };
    const args = f.args.trim();
    if (args.length > TRIGGER_LIMITS.textChars)
      return { error: `The arguments are too long (over ${TRIGGER_LIMITS.textChars} characters).` };
    action = { kind: "skill", skill, ...(args ? { args } : {}) };
  } else {
    const text = f.text.trim();
    if (!text) return { error: f.kind === "notify" ? "Write the message to post." : "Write the prompt to run." };
    if (text.length > TRIGGER_LIMITS.textChars)
      return { error: `That is too long (over ${TRIGGER_LIMITS.textChars} characters).` };
    action =
      f.kind === "notify"
        ? { kind: "notify", message: text, ...(f.ring ? { ring: true } : {}) }
        : { kind: "prompt", prompt: text };
  }
  if (JSON.stringify(action) !== JSON.stringify(trigger?.action)) patch.action = action;

  // Lateness, catch-up and overlap are for schedules; an event trigger leaves them alone.
  if (f.startKind === "schedule") {
    if (trigger || f.lateness !== "") {
      const lateness = Number(f.lateness);
      if (!Number.isInteger(lateness) || lateness < 1 || lateness > TRIGGER_LIMITS.maxLatenessMinutes)
        return { error: `Lateness is 1 to ${TRIGGER_LIMITS.maxLatenessMinutes} minutes.` };
      if (lateness !== trigger?.latenessMinutes) patch.latenessMinutes = lateness;
    }
    if (f.catchUp !== trigger?.catchUp) patch.catchUp = f.catchUp;
    if (f.overlap !== trigger?.overlap) patch.overlap = f.overlap;
  }

  if (f.landing !== trigger?.landing) patch.landing = f.landing;
  if (f.report !== trigger?.report) patch.report = f.report;
  if (f.hideInList !== trigger?.hideInList) patch.hideInList = f.hideInList;
  if (f.profile !== trigger?.profile) patch.profile = f.profile;
  const nextSpaceId = f.spaceId || null;
  if (nextSpaceId !== (trigger?.spaceId ?? null)) patch.spaceId = nextSpaceId;
  if (!trigger) {
    if (!agentId) return { error: "Choose an agent." };
    const { landing, report, hideInList, profile, latenessMinutes, catchUp, overlap } = patch;
    return {
      create: {
        agentId,
        name,
        start,
        action,
        landing,
        report,
        hideInList,
        profile,
        latenessMinutes,
        catchUp,
        overlap,
        ...(nextSpaceId ? { spaceId: nextSpaceId } : {}),
      },
    };
  }

  if (f.allow.length !== trigger.allow.length)
    patch.allow = f.allow.map(
      ({ tool, destination }): TriggerAllow => (destination ? { tool, destination } : { tool }),
    );
  return { patch };
}

type Props = { api: Api; onSaved: (trigger: Trigger) => void } & (
  | { trigger: Trigger; agents?: never; sources?: never; onCancel?: never }
  | { trigger?: never; agents: Agent[]; sources: EventSourceView[]; onCancel: () => void }
);

export function TriggerForm({ api, trigger, agents, sources, onSaved, onCancel }: Props) {
  const creating = trigger === undefined;
  const [selectedAgent, setSelectedAgent] = useState(agents?.[0]?.id ?? "");
  const agentId = trigger?.agentId ?? selectedAgent;
  const [form, setForm] = useState(() => (trigger ? formFromTrigger(trigger) : newForm(agents?.[0])));
  const [synced, setSynced] = useState(trigger);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const availableSkills =
    skills?.filter((s) => s.agents === null || s.agents.includes(agentId)).map((s) => s.name) ?? [];
  const ids = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (creating) nameInput.current?.focus();
  }, [creating]);

  // The agent's saved skills, for the skill field: fetched once, when the action is (or becomes) a skill.
  useEffect(() => {
    if (form.kind !== "skill" || skills !== null) return;
    let live = true;
    Promise.resolve()
      .then(() => api.getSkills())
      .then(
        (r) => live && setSkills(r.skills),
        () => live && setSkills([]),
      );
    return () => {
      live = false;
    };
  }, [api, form.kind, skills]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.listSpaces?.({ status: "active" }))
      .then(
        (r) => {
          if (live && r) setSpaces(r.spaces);
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [api]);

  // The server's copy changed (a run finished, someone edited it): follow it, but keep the fields you are editing.
  if (trigger && synced && trigger !== synced) {
    const base = formFromTrigger(synced);
    const next = formFromTrigger(trigger);
    if (!same(base, next)) {
      if (!same(form, base)) setChangedElsewhere(true);
      setForm(mergeForm(form, base, next));
    }
    setSynced(trigger);
  }
  useReportUnsaved(
    !same(
      form,
      trigger
        ? formFromTrigger(trigger)
        : { ...newForm(undefined), profile: triggerProfile(agents?.find((a) => a.id === agentId)) },
    ),
  );

  const set = (patch: Partial<Form>) => {
    setSaved(false);
    setForm((f) => ({ ...f, ...patch }));
  };
  const built = buildSubmission(form, agentId, trigger);
  const dirty = !("patch" in built) || Object.keys(built.patch).length > 0;

  async function save() {
    if ("error" in built) return;
    setBusy(true);
    setError(null);
    try {
      if ("create" in built) {
        const { trigger: created } = await api.createTrigger(built.create);
        onSaved(created);
      } else if (trigger) {
        const r = await api.updateTrigger(trigger.id, built.patch);
        setForm(formFromTrigger(r.trigger));
        setSynced(r.trigger);
        setChangedElsewhere(false);
        onSaved(r.trigger);
        setSaved(true);
      }
    } catch (e) {
      setError(describeSetupError(e));
    } finally {
      setBusy(false);
    }
  }

  const kind = form.kind;
  return (
    <form
      className={`cfg-form flex min-w-0 flex-col gap-5 ${creating ? "" : "border-t pt-5"}`}
      aria-label={creating ? "New trigger" : "Settings"}
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !busy) void save();
      }}
    >
      {!creating && (
        <h4 className="memory-h m-0 flex items-center gap-2 text-base font-semibold tracking-tight">Settings</h4>
      )}
      {agents && (
        <Field>
          <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-agent`}>
            Agent
            <NativeSelect
              id={`${ids}-agent`}
              value={agentId}
              disabled={busy}
              onChange={(e) => {
                const nextAgent = agents.find((a) => a.id === e.target.value);
                setSelectedAgent(e.target.value);
                set({ skill: "", profile: triggerProfile(nextAgent) });
              }}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </NativeSelect>
          </label>
        </Field>
      )}
      <Field>
        <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-name`}>
          Name
          <Input
            id={`${ids}-name`}
            ref={nameInput}
            type="text"
            value={form.name}
            maxLength={TRIGGER_LIMITS.nameChars}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
      </Field>

      <fieldset
        className="cfg-group m-0 flex min-w-0 flex-col gap-3 border-0 p-0 [&_legend]:mb-3 [&_legend]:p-0 [&_legend]:text-sm [&_legend]:font-medium"
        disabled={busy}
      >
        <legend>When it starts</legend>
        <Field>
          <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-start`}>
            Starts
            <NativeSelect
              id={`${ids}-start`}
              value={form.startKind}
              onChange={(e) => set({ startKind: e.target.value as Form["startKind"] })}
            >
              <option value="schedule">On a schedule</option>
              <option value="event" disabled={sources?.length === 0}>
                When an event arrives
              </option>
            </NativeSelect>
          </label>
        </Field>
        {form.startKind === "event" && (
          <div className="cfg-row flex flex-wrap gap-3 [&>[data-slot=field]]:min-w-0 [&>[data-slot=field]]:flex-[1_1_9rem]">
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-source`}>
                Event source
                {sources ? (
                  <NativeSelect
                    id={`${ids}-source`}
                    value={form.source}
                    onChange={(e) => set({ source: e.target.value })}
                  >
                    <option value="">Choose an event source…</option>
                    {sources.map((source) => (
                      <option key={source.id} value={source.id}>
                        {source.name === source.id ? source.name : `${source.name} (${source.id})`}
                      </option>
                    ))}
                  </NativeSelect>
                ) : (
                  <Input
                    id={`${ids}-source`}
                    type="text"
                    value={form.source}
                    autoComplete="off"
                    onChange={(e) => set({ source: e.target.value })}
                  />
                )}
              </label>
            </Field>
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-types`}>
                Event types
                <Input
                  id={`${ids}-types`}
                  type="text"
                  value={form.types}
                  autoComplete="off"
                  placeholder="items.new items.changed, or *"
                  onChange={(e) => set({ types: e.target.value })}
                />
              </label>
            </Field>
          </div>
        )}
      </fieldset>
      {form.startKind === "schedule" && (
        <ScheduleEditor draft={form.schedule} disabled={busy} onChange={(schedule) => set({ schedule })} />
      )}

      <fieldset
        className="cfg-group m-0 flex min-w-0 flex-col gap-3 border-0 p-0 [&_legend]:mb-3 [&_legend]:p-0 [&_legend]:text-sm [&_legend]:font-medium"
        disabled={busy}
      >
        <legend>What it does</legend>
        <Field>
          <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-kind`}>
            Action
            <NativeSelect
              id={`${ids}-kind`}
              value={form.kind}
              onChange={(e) => set({ kind: e.target.value as Form["kind"] })}
            >
              {(["notify", "prompt", "skill"] as const).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABEL[k]}
                </option>
              ))}
            </NativeSelect>
          </label>
        </Field>
        {kind === "skill" ? (
          <>
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-skill`}>
                Skill
                <NativeSelect id={`${ids}-skill`} value={form.skill} onChange={(e) => set({ skill: e.target.value })}>
                  {form.skill === "" && <option value="">Choose a skill…</option>}
                  {availableSkills.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                  {form.skill !== "" && !availableSkills.includes(form.skill) && (
                    <option value={form.skill}>{skills === null ? form.skill : `${form.skill} (missing)`}</option>
                  )}
                </NativeSelect>
              </label>
            </Field>
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-args`}>
                Arguments (optional)
                <Textarea
                  id={`${ids}-args`}
                  rows={2}
                  value={form.args}
                  onChange={(e) => set({ args: e.target.value })}
                />
              </label>
            </Field>
          </>
        ) : (
          <>
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-text`}>
                {kind === "notify" ? "Message" : "Prompt"}
                <Textarea
                  id={`${ids}-text`}
                  rows={kind === "notify" ? 2 : 4}
                  value={form.text}
                  onChange={(e) => set({ text: e.target.value })}
                />
              </label>
            </Field>
            {kind === "notify" && (
              <div className="flex flex-col gap-1">
                <label
                  className="flex min-h-9 cursor-pointer items-center gap-2.5 text-sm font-medium"
                  htmlFor={`${ids}-ring`}
                >
                  <input
                    id={`${ids}-ring`}
                    type="checkbox"
                    className={NATIVE_CHECK}
                    checked={form.ring}
                    onChange={(e) => set({ ring: e.target.checked })}
                  />
                  Ring phone for this reminder
                </label>
                <p className="m-0 pl-7 text-xs text-muted-foreground">
                  Rings for up to 2 minutes on Android devices with phone ring enabled.
                </p>
              </div>
            )}
          </>
        )}
      </fieldset>

      {(kind !== "notify" || form.startKind === "schedule") && (
        <fieldset
          className="cfg-group m-0 flex min-w-0 flex-col gap-3 border-0 p-0 [&_legend]:mb-3 [&_legend]:p-0 [&_legend]:text-sm [&_legend]:font-medium"
          disabled={busy}
        >
          <legend>Runs</legend>
          {kind !== "notify" && (
            <Field>
              <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-space`}>
                Target Space (optional)
                <NativeSelect
                  id={`${ids}-space`}
                  value={form.spaceId}
                  onChange={(e) => set({ spaceId: e.target.value })}
                >
                  <option value="">None</option>
                  {spaces.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.title}
                    </option>
                  ))}
                  {form.spaceId && !spaces.some((sp) => sp.id === form.spaceId) && (
                    <option value={form.spaceId}>{form.spaceId}</option>
                  )}
                </NativeSelect>
              </label>
            </Field>
          )}
          {kind !== "notify" && (
            <div className="cfg-row flex flex-wrap gap-3 [&>[data-slot=field]]:min-w-0 [&>[data-slot=field]]:flex-[1_1_9rem]">
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-landing`}>
                  Where it runs
                  <NativeSelect
                    id={`${ids}-landing`}
                    value={form.landing}
                    onChange={(e) => set({ landing: e.target.value as Form["landing"] })}
                  >
                    {(["new", "ongoing"] as const).map((l) => (
                      <option key={l} value={l}>
                        {LANDING_LABEL[l]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              </Field>
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-report`}>
                  Report to your chat
                  <NativeSelect
                    id={`${ids}-report`}
                    value={form.report}
                    onChange={(e) => {
                      const nextReport = e.target.value as ReportSetting;
                      const followDefault = form.hideInList === (form.report !== "never");
                      set({
                        report: nextReport,
                        ...(followDefault ? { hideInList: nextReport !== "never" } : {}),
                      });
                    }}
                  >
                    {(["never", "on_change", "always"] as const).map((r) => (
                      <option key={r} value={r}>
                        {REPORT_LABEL[r]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              </Field>
            </div>
          )}
          {kind !== "notify" && (
            <div className="cfg-row flex flex-wrap gap-3 [&>[data-slot=field]]:min-w-0 [&>[data-slot=field]]:flex-[1_1_9rem]">
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-chat-list`}>
                  Chat list
                  <NativeSelect
                    id={`${ids}-chat-list`}
                    value={form.hideInList ? "hide" : "show"}
                    onChange={(e) => set({ hideInList: e.target.value === "hide" })}
                  >
                    <option value="show">{chatListLabel(false)}</option>
                    <option value="hide">{chatListLabel(true)}</option>
                  </NativeSelect>
                </label>
              </Field>
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-profile`}>
                  Permissions for its runs
                  <NativeSelect
                    id={`${ids}-profile`}
                    value={form.profile}
                    onChange={(e) => set({ profile: e.target.value as Form["profile"] })}
                  >
                    {PROFILES.map((p) => (
                      <option key={p} value={p}>
                        {PROFILE_LABEL[p]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              </Field>
            </div>
          )}
          {form.startKind === "schedule" && (
            <div className="cfg-row flex flex-wrap gap-3 [&>[data-slot=field]]:min-w-0 [&>[data-slot=field]]:flex-[1_1_9rem]">
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-late`}>
                  Skip if late by (minutes)
                  <Input
                    id={`${ids}-late`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={TRIGGER_LIMITS.maxLatenessMinutes}
                    step={1}
                    placeholder={creating ? "Automatic" : undefined}
                    value={form.lateness}
                    onChange={(e) => set({ lateness: e.target.value })}
                  />
                </label>
              </Field>
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-catchup`}>
                  If a run is missed
                  <NativeSelect
                    id={`${ids}-catchup`}
                    value={form.catchUp}
                    onChange={(e) => set({ catchUp: e.target.value as Form["catchUp"] })}
                  >
                    {(["once", "skip"] as const).map((c) => (
                      <option key={c} value={c}>
                        {CATCH_UP_LABEL[c]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              </Field>
            </div>
          )}
          {form.startKind === "schedule" && kind !== "notify" && (
            <div className="cfg-row flex flex-wrap gap-3 [&>[data-slot=field]]:min-w-0 [&>[data-slot=field]]:flex-[1_1_9rem]">
              <Field>
                <label className="flex min-w-0 flex-col gap-2 text-sm font-medium" htmlFor={`${ids}-overlap`}>
                  If the last run is still going
                  <NativeSelect
                    id={`${ids}-overlap`}
                    value={form.overlap}
                    onChange={(e) => set({ overlap: e.target.value as Form["overlap"] })}
                  >
                    {(["skip", "queue"] as const).map((o) => (
                      <option key={o} value={o}>
                        {OVERLAP_LABEL[o]}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              </Field>
            </div>
          )}
          {kind !== "notify" &&
            (form.profile === "yolo" ? (
              <InlineAlert tone="attention" className="cfg-hint approval-warn yolo-warn text-xs">
                {PROFILE_HELP.yolo} Content its runs read on the web could talk the agent into things you wouldn't
                choose.
              </InlineAlert>
            ) : (
              <p className="cfg-hint m-0 text-xs text-muted-foreground">{PROFILE_HELP[form.profile]}</p>
            ))}
        </fieldset>
      )}

      {!creating && kind !== "notify" && (
        <fieldset
          className="cfg-group m-0 flex min-w-0 flex-col gap-3 border-0 p-0 [&_legend]:mb-3 [&_legend]:p-0 [&_legend]:text-sm [&_legend]:font-medium"
          disabled={busy}
        >
          <legend>Allowed without asking</legend>
          {form.allow.length === 0 ? (
            <p className="cfg-hint m-0 text-xs text-muted-foreground">None</p>
          ) : (
            <ul
              className="cfg-allow m-0 flex list-none flex-col gap-2 p-0 [&>li]:flex [&>li]:items-center [&>li]:gap-2 [&>li]:rounded-2xl [&>li]:border [&>li]:p-3"
              aria-label="Allowed without asking"
            >
              {form.allow.map((a, i) => (
                <li key={`${a.tool}\n${a.destination ?? ""}`}>
                  <span className="cfg-allow-main flex min-w-0 flex-1 flex-col gap-1">
                    <span className="cfg-allow-tool flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium [overflow-wrap:anywhere]">
                      {a.label}
                      <Badge className="class-chip">{CLASS_LABEL[a.actionClass]}</Badge>
                    </span>
                    <span className="cfg-allow-meta text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {a.tool}
                      {a.destination ? ` to ${a.destination}` : " to any destination"}
                    </span>
                  </span>
                  <Tip label={`Remove ${a.label}${a.destination ? ` to ${a.destination}` : ""}`}>
                    <Button
                      size="icon-sm"
                      variant="outline"
                      type="button"
                      aria-label={`Remove ${a.label}${a.destination ? ` to ${a.destination}` : ""}`}
                      onClick={() => set({ allow: form.allow.filter((_, j) => j !== i) })}
                    >
                      <Icon name="close" />
                    </Button>
                  </Tip>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
      )}

      {changedElsewhere && dirty && (
        <InlineAlert tone="attention">
          This trigger changed somewhere else while you were editing. Your edits are kept; everything else shows the new
          values.
        </InlineAlert>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
      <div className="cfg-save flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        {"error" in built && dirty && (!creating || form.name.trim() !== "") && (
          <span className="cfg-problem flex-[1_1_12rem] text-xs text-destructive">{built.error}</span>
        )}
        {saved && !dirty && (
          <span role="status" className="cfg-note text-sm text-muted-foreground">
            Saved.
          </span>
        )}
        {onCancel && (
          <Button variant="ghost" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button variant="default" type="submit" disabled={!dirty || "error" in built || busy} aria-busy={busy}>
          {creating ? (busy ? "Creating…" : "Create trigger") : busy ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
