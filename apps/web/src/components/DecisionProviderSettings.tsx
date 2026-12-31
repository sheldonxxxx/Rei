import { CLOUDFLARE_DECISION_MODELS, type DecisionEndpointApi, type ProviderConnection } from "@rei/protocol";
import { useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldDescription } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { ConfirmDialog } from "./dialogParts.tsx";

function selection(row?: ProviderConnection) {
  return {
    id: row?.id,
    name: row?.name ?? "",
    baseUrl: row?.baseUrl ?? "",
    decisionApi: row?.decisionApi ?? ("systemone" as DecisionEndpointApi),
    models: row?.models ?? [],
    apiKey: "",
  };
}

export function DecisionProviderSettings({
  api,
}: {
  api: Pick<Api, "getProviders" | "saveProvider" | "removeProvider">;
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
  const cloudflare = form.decisionApi === "cloudflare";
  const current = rows.find((row) => row.id === form.id);
  const update = (change: Partial<typeof form>) => setForm((current) => ({ ...current, ...change }));

  useEffect(() => {
    let active = true;
    void api.getProviders().then(
      ({ connections }) => {
        if (active) setRows(connections.filter((row) => row.kind === "decision"));
      },
      (error) => {
        if (active) setError(describeError(error));
      },
    );
    return () => {
      active = false;
    };
  }, [api]);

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
        kind: "decision",
        ...(id ? { id } : {}),
        ...(key ? { apiKey: key } : {}),
      });
      setRows((previous) => [...previous.filter((row) => row.id !== saved.id), saved]);
      open();
      setNotice(`Saved ${saved.name}.`);
    } catch (error) {
      setError(describeError(error));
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
      setRows((previous) => previous.filter((current) => current.id !== row.id));
      if (form.id === row.id) open();
      setRemoving(null);
      setNotice(`Removed ${row.name}.`);
    } catch (error) {
      setError(describeError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <section className="divide-y rounded-2xl border" aria-label="Saved decision providers">
        {!rows.length && <p className="m-0 p-4 text-sm text-muted-foreground">No decision providers connected.</p>}
        {rows.map((row) => (
          <div className="flex flex-wrap items-center gap-3 p-4" key={row.id}>
            <div className="min-w-0 flex-[1_1_12rem]">
              <p className="m-0 break-words text-sm font-medium">{row.name}</p>
              <p className="m-0 mt-1 break-words text-xs text-muted-foreground">{row.models.join(", ")}</p>
              <p className="m-0 mt-1 break-words text-xs text-muted-foreground">
                Provider ID <code>{row.id}</code>
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                open(row);
                setError("");
                setNotice("");
              }}
            >
              Edit<span className="sr-only"> {row.name}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setError("");
                setRemoving(row);
              }}
            >
              Remove<span className="sr-only"> {row.name}</span>
            </Button>
          </div>
        ))}
      </section>
      <form
        method="post"
        aria-labelledby="decision-form-title"
        className="grid min-w-0 grid-cols-1 gap-4 rounded-2xl border p-4"
        onSubmit={(event) => void save(event)}
      >
        <h2 id="decision-form-title" className="m-0 text-sm font-medium">
          {form.id ? "Edit decision provider" : "Add a decision provider"}
        </h2>
        <Field className="gap-2">
          <Label htmlFor="decision-api">Provider</Label>
          <NativeSelect
            id="decision-api"
            name="decisionApi"
            value={form.decisionApi}
            disabled={busy}
            onChange={(event) => {
              const decisionApi = event.target.value as DecisionEndpointApi;
              update({
                decisionApi,
                baseUrl: "",
                apiKey: "",
                models: decisionApi === "cloudflare" ? [CLOUDFLARE_DECISION_MODELS[1]] : [],
              });
              setError("");
            }}
          >
            <option value="systemone">System One-compatible endpoint</option>
            <option value="cloudflare">Cloudflare Workers AI</option>
          </NativeSelect>
        </Field>
        <Field className="gap-2">
          <Label htmlFor="decision-name">Name</Label>
          <Input
            id="decision-name"
            name="name"
            required
            maxLength={80}
            value={form.name}
            disabled={busy}
            onChange={(event) => update({ name: event.target.value })}
          />
        </Field>
        <Field className="gap-2">
          <Label htmlFor="decision-base-url">{cloudflare ? "Workers AI account URL" : "Base URL"}</Label>
          <Input
            id="decision-base-url"
            name="baseUrl"
            type="url"
            required
            aria-describedby="decision-url-help"
            value={form.baseUrl}
            disabled={busy}
            onChange={(event) => update({ baseUrl: event.target.value })}
          />
          <FieldDescription id="decision-url-help" className="[overflow-wrap:anywhere]">
            {cloudflare
              ? "Use https://api.cloudflare.com/client/v4/accounts/<account_id>/ai."
              : "Enter the base URL before /systemone, for example https://api.example.com/v1."}
          </FieldDescription>
        </Field>
        <Field className="gap-2">
          <Label htmlFor="decision-key">{cloudflare ? "API token" : "API key (optional)"}</Label>
          <Input
            id="decision-key"
            name="apiKey"
            type="password"
            autoComplete="new-password"
            required={
              cloudflare && !rows.some((row) => row.id === form.id && row.decisionApi === "cloudflare" && row.connected)
            }
            value={form.apiKey}
            disabled={busy}
            onChange={(event) => update({ apiKey: event.target.value })}
          />
          {current && (
            <FieldDescription>
              {current.baseUrl !== form.baseUrl || current.decisionApi !== form.decisionApi
                ? "Re-enter the key if the current connection uses one."
                : "Leave blank to keep the saved key."}
            </FieldDescription>
          )}
        </Field>
        <Field className="min-w-0 gap-2">
          <Label htmlFor="decision-models">Model IDs</Label>
          <TagInput
            id="decision-models"
            value={form.models}
            placeholder="Type a model ID and press Enter"
            disabled={busy}
            onChange={(models) => update({ models })}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {form.id ? "Save changes" : "Save decision provider"}
          </Button>
          {form.id && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                open();
                setError("");
              }}
            >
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
