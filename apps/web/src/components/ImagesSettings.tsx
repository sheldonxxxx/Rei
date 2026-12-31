import type {
  CheckImageModelResponse,
  ImageAspectRatio,
  ImageBackground,
  ImageDefaults,
  ImageFormat,
  ImageResolution,
  ImageSettings,
  ProviderConnection,
} from "@rei/protocol";
import { IMAGE_ASPECT_RATIOS, IMAGE_BACKGROUNDS, IMAGE_FORMATS, IMAGE_RESOLUTIONS } from "@rei/protocol";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldDescription } from "@/components/primitives/field.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { settingsHref } from "../lib/route.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { CodexImagesSettings } from "./CodexImagesSettings.tsx";

type ImagesApi = Pick<
  Api,
  | "getCodexImages"
  | "startCodexImagesSignIn"
  | "cancelCodexImagesSignIn"
  | "signOutCodexImages"
  | "getProviders"
  | "checkImageModel"
  | "getImageSettings"
  | "updateImageSettings"
>;

/** The link that opens a chat provider's editor under Settings → Providers → Chat. */
export const providerEditHref = (id: string) => `${settingsHref("providers")}?edit=${encodeURIComponent(id)}`;

const FORMAT_LABELS: Record<ImageFormat, string> = { png: "PNG", jpeg: "JPEG", webp: "WebP" };
const BACKGROUND_LABELS: Record<ImageBackground, string> = {
  auto: "Automatic",
  opaque: "Opaque",
  transparent: "Transparent",
};

/** Settings → Providers → Images: the image providers, then which model Rei uses and its default options. */
export function ImagesSettings({ api }: { api: ImagesApi }) {
  return (
    <div className="flex min-w-0 flex-col gap-8">
      <section className="flex min-w-0 flex-col gap-6" aria-label="Image providers">
        <CodexImagesSettings api={api} />
        <GeminiImageProviders api={api} />
      </section>
      <ImageModelSettings api={api} />
    </div>
  );
}

function GeminiImageProviders({ api }: { api: ImagesApi }) {
  const [rows, setRows] = useState<ProviderConnection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, CheckImageModelResponse>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    void api
      .getProviders()
      .then((providers) => {
        if (mounted.current) setRows(providers.connections.filter((row) => row.kind === "gemini"));
      })
      .catch((cause) => {
        if (mounted.current) setError(describeError(cause));
      });
    return () => {
      mounted.current = false;
    };
  }, [api]);

  const check = async (row: ProviderConnection, model: string) => {
    const key = `${row.id}/${model}`;
    setChecking(key);
    try {
      const result = await api.checkImageModel(row.id, model);
      if (mounted.current) setResults((current) => ({ ...current, [key]: result }));
    } catch (cause) {
      if (mounted.current)
        setResults((current) => ({ ...current, [key]: { ok: false, message: describeError(cause) } }));
    } finally {
      if (mounted.current) setChecking(null);
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-4" aria-label="Gemini images">
      <div>
        <h3 className="m-0 text-base font-medium">Gemini</h3>
        <p className="mt-1 mb-0 text-sm text-muted-foreground">
          The image models of each Gemini provider. Add a provider or change its models under Chat.
        </p>
      </div>
      {error && (
        <p role="alert" className="m-0 text-sm text-destructive">
          {error}
        </p>
      )}
      {rows?.length === 0 && (
        <p className="m-0 rounded-2xl border p-4 text-sm text-muted-foreground">
          No Gemini provider yet.{" "}
          <a className="underline" href={settingsHref("providers")}>
            Add one under Chat
          </a>
          .
        </p>
      )}
      {rows?.map((row) => (
        <div key={row.id} className="flex min-w-0 flex-col gap-3 rounded-2xl border p-4">
          <div className="flex flex-wrap items-center gap-3">
            <p className="m-0 min-w-24 flex-1 truncate text-sm font-medium">{row.name}</p>
            <a className="text-sm underline" href={providerEditHref(row.id)}>
              Edit provider
            </a>
          </div>
          {(row.imageModels ?? []).length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">No image models. Scan or add them in the editor.</p>
          ) : (
            <ul className="m-0 grid list-none gap-3 p-0" aria-label={`${row.name} image models`}>
              {(row.imageModels ?? []).map((model) => {
                const key = `${row.id}/${model}`;
                const result = results[key];
                return (
                  <li key={model} className="grid gap-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <code className="min-w-24 flex-1 truncate text-sm">{model}</code>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={checking !== null}
                        onClick={() => void check(row, model)}
                      >
                        {checking === key ? "Checking…" : "Check image"}
                      </Button>
                    </div>
                    {result?.ok && result.image ? (
                      <img
                        className="size-32 rounded-2xl border object-cover"
                        src={`data:${result.mimeType ?? "image/png"};base64,${result.image}`}
                        alt={`Check result from ${model}`}
                      />
                    ) : result ? (
                      <p role="alert" className="m-0 text-sm text-destructive">
                        {result.message}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ))}
      {rows && rows.length > 0 && (
        <p className="m-0 text-xs text-muted-foreground">Check image makes one real 1K image, which Google bills.</p>
      )}
    </section>
  );
}

/** The form's values with the defaults in one order, so setting one and clearing it again is no edit. */
const formValues = (imageModel: string, editModel: string, defaults: ImageDefaults) => ({
  imageModel,
  editModel,
  defaults: Object.entries(defaults).sort(([a], [b]) => a.localeCompare(b)),
});

function ImageModelSettings({ api }: { api: ImagesApi }) {
  const [settings, setSettings] = useState<ImageSettings | null>(null);
  const [imageModel, setImageModel] = useState("");
  const [editModel, setEditModel] = useState("");
  const [defaults, setDefaults] = useState<ImageDefaults>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const mounted = useRef(true);

  const { dirty, markSaved } = useDirtyBaseline(formValues(imageModel, editModel, defaults));
  useReportUnsaved(dirty);

  const apply = useCallback(
    (next: ImageSettings) => {
      setSettings(next);
      setImageModel(next.imageModel ?? "");
      setEditModel(next.editModel ?? "");
      setDefaults(next.defaults);
      markSaved(formValues(next.imageModel ?? "", next.editModel ?? "", next.defaults));
    },
    [markSaved],
  );
  useEffect(() => {
    mounted.current = true;
    void api
      .getImageSettings()
      .then((next) => {
        if (mounted.current) apply(next);
      })
      .catch((cause) => {
        if (mounted.current) setError(describeError(cause));
      });
    return () => {
      mounted.current = false;
    };
  }, [api, apply]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.updateImageSettings({
        imageModel: imageModel || null,
        editModel: editModel || null,
        defaults,
      });
      if (!mounted.current) return;
      apply(next);
      setSaved(true);
    } catch (cause) {
      if (mounted.current) setError(describeError(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const setDefault = <K extends keyof ImageDefaults>(key: K, value: string) => {
    setSaved(false);
    setDefaults((current) => {
      const next = { ...current };
      if (value) next[key] = value as ImageDefaults[K];
      else delete next[key];
      return next;
    });
  };

  if (!settings)
    return error ? (
      <p role="alert" className="m-0 text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p role="status" className="m-0 text-sm text-muted-foreground">
        Loading image settings…
      </p>
    );
  const known = new Set(settings.models.map((model) => model.id));
  const missingImage = !!imageModel && !known.has(imageModel);
  const missingEdit = !!editModel && !known.has(editModel);
  const label = (id: string) => {
    const model = settings.models.find((entry) => entry.id === id);
    return model ? `${model.model} · ${model.providerName}` : `${id} (missing)`;
  };
  return (
    <form
      className="grid min-w-0 gap-4 rounded-2xl border p-4"
      aria-label="Image settings"
      onSubmit={(e) => void save(e)}
    >
      <div>
        <h3 className="m-0 text-base font-medium">Models and defaults</h3>
        <p className="mt-1 mb-0 text-sm text-muted-foreground">
          Agents use these when they make or edit images. An agent can still ask for other options in a call.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field className="gap-2">
          <Label htmlFor="image-model">Image model</Label>
          <NativeSelect
            id="image-model"
            value={imageModel}
            disabled={busy}
            aria-invalid={missingImage || undefined}
            onChange={(e) => {
              setSaved(false);
              setImageModel(e.target.value);
            }}
          >
            <option value="">Codex while signed in</option>
            {missingImage && <option value={imageModel}>{label(imageModel)}</option>}
            {settings.models.map((model) => (
              <option key={model.id} value={model.id}>
                {label(model.id)}
              </option>
            ))}
          </NativeSelect>
          <FieldDescription>Makes new images.</FieldDescription>
        </Field>
        <Field className="gap-2">
          <Label htmlFor="image-edit-model">Edit model</Label>
          <NativeSelect
            id="image-edit-model"
            value={editModel}
            disabled={busy}
            aria-invalid={missingEdit || undefined}
            onChange={(e) => {
              setSaved(false);
              setEditModel(e.target.value);
            }}
          >
            <option value="">Same as the image model</option>
            {missingEdit && <option value={editModel}>{label(editModel)}</option>}
            {settings.models
              .filter((model) => model.edits)
              .map((model) => (
                <option key={model.id} value={model.id}>
                  {label(model.id)}
                </option>
              ))}
          </NativeSelect>
          <FieldDescription>Changes images from reference files.</FieldDescription>
        </Field>
      </div>
      {(missingImage || missingEdit) && (
        <p role="alert" className="m-0 text-sm text-destructive">
          A saved model is not set up anymore. Choose another, or agents will be told the image model is not set up.
        </p>
      )}
      <fieldset className="grid min-w-0 gap-4 border-0 border-t p-0 pt-4 sm:grid-cols-2">
        <legend className="mb-3 text-sm font-medium">Defaults</legend>
        <DefaultSelect
          id="image-aspect-ratio"
          label="Aspect ratio"
          value={defaults.aspectRatio}
          options={IMAGE_ASPECT_RATIOS.map((value: ImageAspectRatio) => [value, value])}
          disabled={busy}
          onChange={(value) => setDefault("aspectRatio", value)}
        />
        <DefaultSelect
          id="image-resolution"
          label="Resolution"
          value={defaults.resolution}
          options={IMAGE_RESOLUTIONS.map((value: ImageResolution) => [value, value])}
          disabled={busy}
          onChange={(value) => setDefault("resolution", value)}
        />
        <DefaultSelect
          id="image-format"
          label="Format"
          value={defaults.format}
          options={IMAGE_FORMATS.map((value: ImageFormat) => [value, FORMAT_LABELS[value]])}
          disabled={busy}
          onChange={(value) => setDefault("format", value)}
        />
        <DefaultSelect
          id="image-background"
          label="Background"
          value={defaults.background}
          options={IMAGE_BACKGROUNDS.map((value: ImageBackground) => [value, BACKGROUND_LABELS[value]])}
          disabled={busy}
          onChange={(value) => setDefault("background", value)}
        />
      </fieldset>
      <p className="m-0 text-xs text-muted-foreground">
        A transparent background makes a PNG. Quality is automatic and one image is made, unless the agent asks.
      </p>
      {error && (
        <p role="alert" className="m-0 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" className="w-fit" disabled={busy}>
          Save
        </Button>
        {saved && (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Saved.
          </p>
        )}
      </div>
    </form>
  );
}

function DefaultSelect({
  id,
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: string | undefined;
  options: Array<[string, string]>;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field className="gap-2">
      <Label htmlFor={id}>{label}</Label>
      <NativeSelect id={id} value={value ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">Provider default</option>
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
}
