import type { StorageSettings, StorageUsage } from "@rei/protocol";
import { useEffect, useId, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldContent, FieldDescription } from "@/components/primitives/field.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { fileSize } from "../lib/size.ts";
import { formatWhen } from "../lib/time.ts";
import { CompactModal } from "./Modal.tsx";
import { PageShell } from "./PageShell.tsx";

type StorageApi = Pick<Api, "getStorage" | "updateStorage">;

const KINDS: Record<keyof StorageUsage, { label: string; note: string }> = {
  traces: { label: "Traces", note: "What each model and tool call sent and received, shown in Inspect" },
  chats: { label: "Chats", note: "The conversations themselves" },
  database: { label: "Database", note: "Settings, memory, Knowledge, Spaces and search" },
  files: { label: "Files", note: "Uploads and Library files" },
  backupCopy: { label: "Backup copy", note: "What the last backup prepared before encrypting it" },
  other: { label: "Other", note: "Plugins, browser downloads and temporary files" },
};
const KEEP = "keep";
const CHOICES = [30, 90, 180, 365];
const days = (n: number) => `${n} days`;

/** Settings > Storage: what takes space, how much room is left, and how long traces are kept. */
export function StorageSettingsPage({ api }: { api: StorageApi }) {
  const [settings, setSettings] = useState<StorageSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A shorter limit waits here for a yes: it deletes. */
  const [asking, setAsking] = useState<number | null>(null);
  const keepId = useId();

  useEffect(() => {
    let live = true;
    api
      .getStorage()
      .then((next) => live && setSettings(next))
      .catch((e) => live && setError(describeError(e)));
    return () => {
      live = false;
    };
  }, [api]);

  const save = async (traceDays: number | null) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.updateStorage({ traceDays }));
      setAsking(null);
    } catch (e) {
      setAsking(null);
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const choose = (value: string) => {
    const next = value === KEEP ? null : Number(value);
    const current = settings?.traceDays ?? null;
    if (next !== null && (current === null || next < current)) setAsking(next);
    else void save(next);
  };

  if (!settings)
    return (
      <PageShell title="Storage">
        {error ? (
          <p role="alert" className="m-0 text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">Measuring…</p>
        )}
      </PageShell>
    );

  const { usage, disk, traceDays } = settings;
  const kinds = usage
    ? (Object.keys(KINDS) as (keyof StorageUsage)[]).sort((a, b) => usage[b] - usage[a]).filter((k) => usage[k] > 0)
    : [];
  const choices =
    traceDays === null || CHOICES.includes(traceDays) ? CHOICES : [...CHOICES, traceDays].sort((a, b) => a - b);
  return (
    <PageShell title="Storage" className="[&>.page-col]:gap-0 [&>.page-col>*+*]:border-t">
      {error && (
        <p role="alert" className="m-0 pb-4 text-sm text-destructive">
          {error}
        </p>
      )}
      {disk && (
        <p
          role={disk.low ? "status" : undefined}
          className={`m-0 pb-4 text-sm ${disk.low ? "attention-text" : "text-muted-foreground"}`}
        >
          {fileSize(disk.freeBytes)} free of {fileSize(disk.totalBytes)} on the disk Rei uses.
          {disk.low && " Rei stops working when it is full."}
        </p>
      )}
      {usage && settings.measuredAt !== null && (
        <Field orientation="vertical" className="min-w-0 gap-3 py-5">
          <FieldContent className="min-w-0">
            <Label className="text-sm font-medium">What takes space</Label>
            <FieldDescription>
              {fileSize(Object.values(usage).reduce((sum, n) => sum + n, 0))} in all, measured{" "}
              {formatWhen(settings.measuredAt)}. The meaning search index and the backup repository are not counted.
            </FieldDescription>
          </FieldContent>
          <ul className="m-0 flex list-none flex-col p-0" aria-label="What takes space">
            {kinds.map((kind) => (
              <li key={kind} className="flex min-w-0 items-baseline justify-between gap-4 py-1.5 text-sm">
                <span className="min-w-0">
                  {KINDS[kind].label}
                  <span className="block text-xs text-muted-foreground">{KINDS[kind].note}</span>
                </span>
                <span className="shrink-0 tabular-nums">{fileSize(usage[kind])}</span>
              </li>
            ))}
          </ul>
        </Field>
      )}
      <Field orientation="vertical" className="min-w-0 gap-3 py-5">
        <FieldContent className="min-w-0">
          <Label htmlFor={keepId} className="text-sm font-medium">
            Keep traces
          </Label>
          <FieldDescription>
            After this, Inspect still shows each step with its time and tokens, but not what it sent and received. Your
            chats stay as they are.
          </FieldDescription>
        </FieldContent>
        <NativeSelect
          id={keepId}
          className="max-sm:w-full"
          value={traceDays === null ? KEEP : String(traceDays)}
          disabled={busy}
          onChange={(e) => choose(e.target.value)}
        >
          <option value={KEEP}>Until I delete the chat</option>
          {choices.map((n) => (
            <option key={n} value={n}>
              {days(n)}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <CompactModal
        open={asking !== null}
        alert
        showClose={false}
        title={`Delete traces older than ${days(asking ?? 0)}?`}
        description="Rei starts within ten minutes, and then does it every day. Deleted traces cannot be brought back, except from a backup."
        onClose={() => setAsking(null)}
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setAsking(null)}>
              Keep them
            </Button>
            <Button type="button" variant="destructive" disabled={busy} onClick={() => void save(asking)}>
              Delete old traces
            </Button>
          </>
        }
      />
    </PageShell>
  );
}
