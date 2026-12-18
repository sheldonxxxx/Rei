import { OPENAI_KNOWN_MODELS, type ProviderConnection, takesAudioInput } from "@rei/protocol";
import { useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Checkbox } from "@/components/primitives/checkbox.tsx";
import { FieldDescription } from "@/components/primitives/field.tsx";
import { Label } from "@/components/primitives/label.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";

type AudioApi = Pick<Api, "getProviders" | "setAudioInput" | "checkAudioInput">;

/** The last check or save of one model: its reply, or what went wrong. */
interface ModelNote {
  ok: boolean;
  text: string;
}

const key = (connection: string, model: string) => `${connection}\u0000${model}`;

/**
 * Which chat models take audio as `input_audio` parts. Flagged models receive inline audio in Rei's own chats and
 * are also listed for outside callers at GET /transcription/models. Saves at once.
 */
export function AudioInputSettings({ api }: { api: AudioApi }) {
  const [rows, setRows] = useState<ProviderConnection[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, ModelNote>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api.getProviders().then(
      ({ connections }) => {
        if (active) setRows(connections.filter((row) => row.connected && takesAudioInput(row)));
      },
      (reason) => {
        if (active) setError(describeError(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [api]);

  const replace = (next: ProviderConnection) =>
    setRows((current) => current?.map((row) => (row.id === next.id ? { ...row, ...next } : row)) ?? current);
  const note = (connection: string, model: string, value: ModelNote) =>
    setNotes((current) => ({ ...current, [key(connection, model)]: value }));

  const toggle = async (connection: ProviderConnection, model: string, enabled: boolean) => {
    setBusy(key(connection.id, model));
    setError(null);
    try {
      replace(await api.setAudioInput(connection.id, model, enabled));
      note(connection.id, model, { ok: true, text: enabled ? "Audio input on." : "Audio input off." });
    } catch (reason) {
      note(connection.id, model, { ok: false, text: describeError(reason) });
    } finally {
      setBusy(null);
    }
  };
  const check = async (connection: ProviderConnection, model: string) => {
    setBusy(key(connection.id, model));
    setError(null);
    note(connection.id, model, { ok: true, text: "Sending a one-second clip…" });
    try {
      const result = await api.checkAudioInput(connection.id, model);
      replace(result.connection);
      note(connection.id, model, {
        ok: result.ok,
        text: result.ok ? `Replied: “${result.message}” Audio input on.` : result.message,
      });
    } catch (reason) {
      note(connection.id, model, { ok: false, text: describeError(reason) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="grid min-w-0 gap-4 rounded-2xl border p-4" aria-labelledby="audio-input-heading">
      <h2 id="audio-input-heading" className="m-0 text-sm font-medium">
        Audio input
      </h2>
      <FieldDescription>
        Mark the models that accept audio, so Rei can pass audio attachments in chat and outside services can send them
        speech via GET /transcription/models. Works for OpenAI, Responses, Chat Completions, and Gemini connections.
      </FieldDescription>
      {rows === null && !error && <p className="m-0 text-sm text-muted-foreground">Loading providers…</p>}
      {rows?.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          No chat provider is connected. Add one in Settings → Providers → Chat.
        </p>
      )}
      {rows?.map((connection) => {
        const models =
          connection.models.length > 0
            ? connection.models
            : connection.kind === "openai"
              ? [...OPENAI_KNOWN_MODELS]
              : [];
        return (
          <div key={connection.id} className="grid min-w-0 gap-1">
            <h3 className="m-0 break-words text-xs font-medium text-muted-foreground">{connection.name}</h3>
            <ul className="m-0 grid list-none divide-y rounded-2xl border p-0" aria-label={`${connection.name} models`}>
              {models.map((model) => {
                const id = key(connection.id, model);
                const checkboxId = `audio-${connection.id}-${model}`.replace(/[^A-Za-z0-9_-]/g, "_");
                const result = notes[id];
                return (
                  <li key={model} className="grid min-w-0 gap-2 p-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2">
                        <Checkbox
                          id={checkboxId}
                          checked={connection.audioInput?.includes(model) ?? false}
                          disabled={busy !== null}
                          onCheckedChange={(value) => void toggle(connection, model, value === true)}
                        />
                        <Label htmlFor={checkboxId} className="min-w-0 break-all font-normal">
                          {model}
                        </Label>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void check(connection, model)}
                      >
                        {busy === id ? "Checking…" : "Check audio"}
                        <span className="sr-only"> for {model}</span>
                      </Button>
                    </div>
                    {result && (
                      <p
                        className={`m-0 break-words text-xs ${result.ok ? "text-muted-foreground" : "text-destructive"}`}
                        role="status"
                      >
                        {result.text}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {rows && rows.length > 0 && (
        <FieldDescription>
          Check audio sends a one-second tone and turns audio input on when the model replies. It is a smoke check: a
          model that ignores audio can still reply.
        </FieldDescription>
      )}
      {error && (
        <p className="m-0 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
