import type { ProviderConnection } from "@rei/protocol";
import { useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldDescription } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { ConfirmDialog } from "./dialogParts.tsx";
import { IconButton } from "./IconButton.tsx";

function selection(row?: ProviderConnection) {
  return {
    id: row?.id,
    name: row?.name ?? "",
    baseUrl: row?.baseUrl ?? "",
    models: row?.models ?? [],
    apiKey: "",
  };
}

/**
 * Speech-to-text endpoints with the OpenAI audio API that other services call through the gateway. They never appear in
 * Rei's chat model pickers; callers list them with GET /transcription/models (docs/gateway-callers.md). Chat models
 * that take audio (Gemini, for example) are flagged in Settings → Models → Audio input instead.
 */
export function TranscriptionProviderSettings({
  api,
}: {
  api: Pick<Api, "getProviders" | "saveProvider" | "removeProvider" | "scanProviderModels">;
}) {
  const [rows, setRows] = useState<ProviderConnection[]>([]);
  const [form, setForm] = useState(() => selection());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [removing, setRemoving] = useState<ProviderConnection | null>(null);
  const { dirty, markSaved } = useDirtyBaseline(form, selection());
  useReportUnsaved(dirty);
  /** Opens a provider in the form, or an empty form. */
  const open = (row?: ProviderConnection) => {
    setForm(selection(row));
    markSaved(selection(row));
  };
  const current = rows.find((row) => row.id === form.id);
  const endpointChanged = !!current && current.baseUrl !== form.baseUrl;
  const update = (change: Partial<typeof form>) => setForm((previous) => ({ ...previous, ...change }));

  useEffect(() => {
    let active = true;
    void api.getProviders().then(
      ({ connections }) => {
        if (active) setRows(connections.filter((row) => row.kind === "transcription"));
      },
      (cause) => {
        if (active) setError(describeError(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [api]);

  const reset = () => {
    open();
    setError("");
  };
  const scan = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await api.scanProviderModels({
        baseUrl: form.baseUrl,
        ...(form.id ? { id: form.id } : {}),
        ...(form.apiKey ? { apiKey: form.apiKey } : {}),
      });
      update({ models: result.models });
      setNotice(
        result.models.length
          ? `Found ${result.models.length} models. Keep only the speech-to-text models before saving.`
          : "No models found.",
      );
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    if (!form.models.length) {
      setError("Add at least one model ID.");
      return;
    }
    setBusy(true);
    try {
      const { id, apiKey: key, ...settings } = form;
      const saved = await api.saveProvider({
        ...settings,
        kind: "transcription",
        ...(id ? { id } : {}),
        ...(key ? { apiKey: key } : {}),
      });
      setRows((previous) => [...previous.filter((row) => row.id !== saved.id), saved]);
      open();
      setNotice(`Saved ${saved.name}.`);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (row: ProviderConnection) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.removeProvider(row.id);
      setRows((previous) => previous.filter((other) => other.id !== row.id));
      if (form.id === row.id) open();
      setRemoving(null);
      setNotice(`Removed ${row.name}.`);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <p className="m-0 text-sm text-muted-foreground">
        Speech-to-text models with the OpenAI audio transcriptions API, for other services that call the gateway. Rei
        does not use them as chat models. For a chat model that takes audio, such as Gemini, add it as a Chat
        Completions provider and turn on audio input in Settings → Models → Audio input.
      </p>
      <section className="divide-y rounded-2xl border" aria-label="Saved transcription providers">
        {!rows.length && <p className="m-0 p-4 text-sm text-muted-foreground">No transcription providers connected.</p>}
        {rows.map((row) => (
          <div className="flex items-center gap-3 p-4" key={row.id}>
            <div className="min-w-0 flex-1">
              <p className="m-0 break-words text-sm font-medium">{row.name}</p>
              <p className="m-0 mt-1 break-words text-xs text-muted-foreground">{row.models.join(", ")}</p>
              <p className="m-0 mt-1 break-words text-xs text-muted-foreground">
                Provider ID <code>{row.id}</code>
              </p>
            </div>
            <IconButton
              icon="edit"
              label={`Edit ${row.name}`}
              disabled={busy}
              onClick={() => {
                open(row);
                setError("");
                setNotice("");
              }}
            />
            <IconButton
              icon="trash"
              label={`Remove ${row.name}`}
              disabled={busy}
              onClick={() => {
                setError("");
                setRemoving(row);
              }}
            />
          </div>
        ))}
      </section>
      <form
        method="post"
        aria-labelledby="transcription-form-title"
        className="grid min-w-0 grid-cols-1 gap-4 rounded-2xl border p-4"
        onSubmit={(event) => void save(event)}
      >
        <h2 id="transcription-form-title" className="m-0 text-sm font-medium">
          {form.id ? "Edit transcription provider" : "Add a transcription provider"}
        </h2>
        <Field className="gap-2">
          <Label htmlFor="transcription-name">Name</Label>
          <Input
            id="transcription-name"
            name="name"
            required
            maxLength={80}
            value={form.name}
            disabled={busy}
            onChange={(event) => update({ name: event.target.value })}
          />
        </Field>
        <Field className="gap-2">
          <Label htmlFor="transcription-base-url">Base URL</Label>
          <Input
            id="transcription-base-url"
            name="baseUrl"
            type="url"
            required
            aria-describedby="transcription-url-help"
            value={form.baseUrl}
            disabled={busy}
            onChange={(event) => update({ baseUrl: event.target.value })}
          />
          <FieldDescription id="transcription-url-help" className="[overflow-wrap:anywhere]">
            The base before /audio/transcriptions, for example https://api.openai.com/v1.
          </FieldDescription>
        </Field>
        <Field className="gap-2">
          <Label htmlFor="transcription-key">API key (optional)</Label>
          <Input
            id="transcription-key"
            name="apiKey"
            type="password"
            autoComplete="new-password"
            value={form.apiKey}
            disabled={busy}
            onChange={(event) => update({ apiKey: event.target.value })}
          />
          {current && (
            <FieldDescription>
              {endpointChanged
                ? "Re-enter the key if the connection uses one: a saved key is not sent to a new URL."
                : "Leave blank to keep the saved key."}
            </FieldDescription>
          )}
        </Field>
        <Field className="min-w-0 gap-2">
          <Label htmlFor="transcription-models">Model IDs</Label>
          <TagInput
            id="transcription-models"
            value={form.models}
            placeholder="Type a model ID and press Enter"
            disabled={busy}
            onChange={(models) => update({ models })}
          />
          <FieldDescription>Scan after entering the URL and key, or type model IDs and press Enter.</FieldDescription>
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            disabled={busy || !form.baseUrl.trim()}
            onClick={() => void scan()}
          >
            Scan models
          </Button>
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {form.id ? "Save changes" : "Save transcription provider"}
          </Button>
          {form.id && (
            <Button type="button" variant="ghost" disabled={busy} onClick={reset}>
              Cancel
            </Button>
          )}
        </div>
        {error && (
          <p className="m-0 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <p className={notice ? "m-0 text-sm" : "sr-only"} role="status">
          {notice}
        </p>
      </form>
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          description={
            <p>
              Rei forgets this connection and its API key. Services that use its models stop working. This can't be
              undone.
            </p>
          }
          error={error || null}
          busy={busy}
          confirmLabel="Remove provider"
          busyLabel="Removing…"
          onCancel={() => {
            setRemoving(null);
            setError("");
          }}
          onConfirm={() => void remove(removing)}
        />
      )}
    </div>
  );
}
