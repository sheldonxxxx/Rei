// Image settings (Settings → Providers → Images): which model makes images, which edits them, and the default options.
// Kept in the meta table like the other runtime settings; the models themselves come from the gateway.
import {
  CODEX_IMAGE_MODEL,
  CODEX_IMAGE_PROVIDER,
  IMAGE_ASPECT_RATIOS,
  IMAGE_BACKGROUNDS,
  IMAGE_FORMATS,
  IMAGE_RESOLUTIONS,
  type ImageDefaults,
  type ImageModel,
} from "@rei/protocol";

const IMAGE_MODEL_KEY = "images.model";
const EDIT_MODEL_KEY = "images.edit_model";
const DEFAULTS_KEY = "images.defaults";

interface MetaStore {
  metaGet(key: string): string | undefined;
  metaSet(key: string, value: string | null): void;
}

export interface SavedImageSettings {
  imageModel: string | null;
  editModel: string | null;
  defaults: ImageDefaults;
}

/** A model id as Settings stores it: `<provider>/<model>`, no spaces. */
export function isImageModelId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,39}\/[^\s/][^\s]{0,99}$/.test(value);
}

/** Only known values survive, so a hand-edited or older value cannot reach the tool. */
export function cleanDefaults(raw: unknown): ImageDefaults {
  if (!raw || typeof raw !== "object") return {};
  const input = raw as Record<string, unknown>;
  const one = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
    typeof value === "string" && allowed.includes(value as T) ? (value as T) : undefined;
  const aspectRatio = one(input.aspectRatio, IMAGE_ASPECT_RATIOS);
  const resolution = one(input.resolution, IMAGE_RESOLUTIONS);
  const format = one(input.format, IMAGE_FORMATS);
  const background = one(input.background, IMAGE_BACKGROUNDS);
  return {
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
    ...(format ? { format } : {}),
    ...(background ? { background } : {}),
  };
}

export function readImageSettings(store: MetaStore): SavedImageSettings {
  let defaults: ImageDefaults = {};
  try {
    defaults = cleanDefaults(JSON.parse(store.metaGet(DEFAULTS_KEY) ?? "{}"));
  } catch {
    // a damaged value means no defaults
  }
  return {
    imageModel: store.metaGet(IMAGE_MODEL_KEY) ?? null,
    editModel: store.metaGet(EDIT_MODEL_KEY) ?? null,
    defaults,
  };
}

export function writeImageSettings(store: MetaStore, patch: Partial<SavedImageSettings>): void {
  if (patch.imageModel !== undefined) store.metaSet(IMAGE_MODEL_KEY, patch.imageModel);
  if (patch.editModel !== undefined) store.metaSet(EDIT_MODEL_KEY, patch.editModel);
  if (patch.defaults !== undefined) {
    const defaults = cleanDefaults(patch.defaults);
    store.metaSet(DEFAULTS_KEY, Object.keys(defaults).length ? JSON.stringify(defaults) : null);
  }
}

/**
 * The model a request uses before any model list is known: the saved image model, else Codex. With references, the
 * saved edit model comes first. Used for the approval's destination; `resolveImageModel` decides for real.
 */
export function intendedImageModel(settings: SavedImageSettings, edit: boolean): string {
  return (edit ? settings.editModel : null) ?? settings.imageModel ?? CODEX_IMAGE_MODEL;
}

/**
 * The model that makes this request, or null when none is set up. Without references: the image model, else Codex
 * while it is signed in. With references: the edit model, else the image model when it can edit. Codex is never a
 * silent fallback for an edit when another image model is chosen.
 */
export function resolveImageModel(
  settings: SavedImageSettings,
  edit: boolean,
  available: readonly ImageModel[],
): ImageModel | null {
  const find = (id: string | null) => (id ? available.find((model) => model.id === id) : undefined);
  const image =
    settings.imageModel !== null
      ? find(settings.imageModel)
      : available.find((model) => model.provider === CODEX_IMAGE_PROVIDER);
  if (!edit) return image ?? null;
  if (settings.editModel !== null) {
    const chosen = find(settings.editModel);
    return chosen?.edits ? chosen : null;
  }
  return image?.edits ? image : null;
}

/** The provider a model id belongs to, as people know it, and the host its requests go to. */
export function imageProvider(modelId: string): { name: string; host: string } {
  return modelId.startsWith(`${CODEX_IMAGE_PROVIDER}/`)
    ? { name: "OpenAI", host: "chatgpt.com" }
    : { name: "Gemini", host: "generativelanguage.googleapis.com" };
}
