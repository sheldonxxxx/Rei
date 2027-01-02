import type { VoiceMode, VoiceSettings } from "@rei/protocol";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldDescription } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect, NativeSelectOption } from "@/components/primitives/native-select.tsx";
import { Switch } from "@/components/primitives/switch.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";

type VoiceApi = Pick<Api, "getVoiceSettings" | "updateVoiceSettings">;

interface VoiceFormState {
  voiceModel: string;
  mode: VoiceMode;
  language: string;
  vocabulary: string[];
  autoSend: boolean;
}

const DEFAULT_FORM: VoiceFormState = {
  voiceModel: "",
  mode: "smart",
  language: "",
  vocabulary: [],
  autoSend: false,
};

function toForm(settings: VoiceSettings): VoiceFormState {
  return {
    voiceModel: settings.voiceModel ?? "",
    mode: settings.mode,
    language: settings.language,
    vocabulary: settings.vocabulary,
    autoSend: settings.autoSend,
  };
}

/** Settings → Providers → Transcription → Voice input defaults, synced across web, Mac, and Android. */
export function VoiceSettingsSection({ api }: { api: VoiceApi }) {
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const [form, setForm] = useState<VoiceFormState>(DEFAULT_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { dirty, markSaved } = useDirtyBaseline(form, DEFAULT_FORM);
  useReportUnsaved(dirty);

  useEffect(() => {
    let active = true;
    void api.getVoiceSettings().then(
      (loaded) => {
        if (!active) return;
        setSettings(loaded);
        const next = toForm(loaded);
        setForm(next);
        markSaved(next);
      },
      (cause) => {
        if (active) setError(describeError(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [api, markSaved]);

  const update = (patch: Partial<VoiceFormState>) => setForm((prev) => ({ ...prev, ...patch }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await api.updateVoiceSettings({
        voiceModel: form.voiceModel.trim() || null,
        mode: form.mode,
        language: form.language.trim(),
        vocabulary: form.vocabulary,
        autoSend: form.autoSend,
      });
      setSettings(saved);
      const next = toForm(saved);
      setForm(next);
      markSaved(next);
      setNotice("Saved voice input settings.");
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  const models = settings?.models ?? [];
  const missingSaved = Boolean(form.voiceModel && !models.some((m) => m.id === form.voiceModel));

  return (
    <section className="mt-8 grid min-w-0 grid-cols-1 gap-4 border-t pt-6" aria-label="Voice input">
      <div>
        <h3 className="m-0 text-base font-medium">Voice input</h3>
        <p className="mt-1 mb-0 text-sm text-muted-foreground">
          Defaults for the microphone button in the composer. Automatic prefers live streaming models (such as Gemini
          Transcribe Live) and falls back to batch transcription.
        </p>
      </div>
      <form className="grid min-w-0 max-w-xl gap-4" onSubmit={(e) => void save(e)}>
        <Field className="gap-2">
          <Label htmlFor="voice-model">Voice model</Label>
          <NativeSelect
            id="voice-model"
            value={form.voiceModel}
            disabled={busy || !settings}
            onChange={(e) => update({ voiceModel: e.target.value })}
          >
            <NativeSelectOption value="">Automatic (prefer live streaming)</NativeSelectOption>
            {missingSaved && (
              <NativeSelectOption value={form.voiceModel}>{form.voiceModel} (missing)</NativeSelectOption>
            )}
            {models.map((m) => (
              <NativeSelectOption key={m.id} value={m.id}>
                {m.providerName} · {m.model} ({m.streaming ? "Live preview" : "Final text only"})
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {!models.length && settings && (
            <FieldDescription>
              No voice models are available yet. Connect a Gemini provider under Chat, add a transcription provider
              above, or turn on Audio input for a chat model.
            </FieldDescription>
          )}
        </Field>
        <Field className="gap-2">
          <Label htmlFor="voice-mode">Output style</Label>
          <NativeSelect
            id="voice-mode"
            value={form.mode}
            disabled={busy || !settings}
            onChange={(e) => update({ mode: e.target.value === "verbatim" ? "verbatim" : "smart" })}
          >
            <NativeSelectOption value="smart">Smart (clean fillers and format)</NativeSelectOption>
            <NativeSelectOption value="verbatim">Verbatim (exact spoken words)</NativeSelectOption>
          </NativeSelect>
          <FieldDescription>
            Smart removes filler words, resolves self-corrections, and adds punctuation when you stop dictating.
          </FieldDescription>
        </Field>
        <Field className="gap-2">
          <Label htmlFor="voice-language">Language hint (optional)</Label>
          <Input
            id="voice-language"
            value={form.language}
            placeholder="Auto-detect (or e.g. en-US, ja-JP, zh-CN)"
            disabled={busy || !settings}
            onChange={(e) => update({ language: e.target.value })}
          />
          <FieldDescription>Leave blank to detect the spoken language automatically.</FieldDescription>
        </Field>
        <Field className="min-w-0 gap-2">
          <Label htmlFor="voice-vocabulary">Personal glossary</Label>
          <TagInput
            id="voice-vocabulary"
            value={form.vocabulary}
            placeholder="Add a name, acronym, or term and press Enter"
            disabled={busy || !settings}
            onChange={(vocabulary) => update({ vocabulary })}
          />
          <FieldDescription>
            Terms added here help recognition spell names and technical words accurately.
          </FieldDescription>
        </Field>
        <Field className="flex-row items-center justify-between gap-4">
          <div className="min-w-0">
            <Label htmlFor="voice-auto-send">Send automatically after stopping</Label>
            <FieldDescription>Off by default so you can review or edit dictated text before sending.</FieldDescription>
          </div>
          <Switch
            id="voice-auto-send"
            checked={form.autoSend}
            disabled={busy || !settings}
            onCheckedChange={(checked) => update({ autoSend: checked === true })}
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !settings || !dirty}>
            Save voice settings
          </Button>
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
    </section>
  );
}
