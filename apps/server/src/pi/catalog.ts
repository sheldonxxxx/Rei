import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ModelCapability, ModelSettingsResponse, ModelsResponse, UpdateModelSettingsRequest } from "@rei/protocol";
import type { AppStore } from "../store/store.ts";
import { HttpError } from "../util/errors.ts";
import {
  type ModelOverride,
  type ModelsConfig,
  type ModelsConfigSource,
  parseModelsConfig,
  validLimit,
} from "./model-config.ts";
import type { ModelRuntime } from "./models.ts";

export interface ModelCatalogDeps {
  store: Pick<AppStore, "modelsInUse">;
  modelsConfig: ModelsConfigSource;
  runtime: ModelRuntime;
  /** Told the default model for new agents after it is saved, and the models connected providers offer. */
  onDefaultModel?: (model: string, offered: ReadonlySet<string>) => void;
}

/** The models an agent can be set to (GET /api/models). */
export class ModelCatalog {
  readonly #d: ModelCatalogDeps;
  constructor(deps: ModelCatalogDeps) {
    this.#d = deps;
  }

  /** Connection names by id, for showing a provider in the trace and usage. */
  providerNames(): Record<string, string> {
    return this.#d.runtime.providerNames();
  }

  async list(): Promise<ModelsResponse> {
    await this.#d.runtime.ensureProviders?.().catch(() => undefined);
    const config = parseModelsConfig(await this.#d.modelsConfig.read().catch(() => undefined));
    // Only connected providers supply choices. Defaults and saved agent selections are not evidence of availability.
    const available = new Set(this.#d.runtime.selectableModels());
    const models = [...available];
    if (available.has(config.default)) {
      models.splice(models.indexOf(config.default), 1);
      models.unshift(config.default);
    }
    // The runtime resolves each model with the user's efforts, so this list is what an agent can pick.
    const thinkingLevels = Object.fromEntries(
      models.map((id) => {
        const ref = this.#d.runtime.ref(id);
        const model = this.#d.runtime.models.getModel(ref.provider, ref.modelId);
        return [id, model ? getSupportedThinkingLevels(model) : []];
      }),
    );
    const allLabels = this.#d.runtime.selectableLabels();
    const labels = Object.fromEntries(models.filter((id) => allLabels[id]).map((id) => [id, allLabels[id]!]));
    return { default: config.default, models, labels, thinkingLevels };
  }

  async settings(): Promise<ModelSettingsResponse> {
    return this.#settings(parseModelsConfig(await this.#d.modelsConfig.read().catch(() => undefined)));
  }

  async update(input: UpdateModelSettingsRequest): Promise<ModelSettingsResponse> {
    if (!this.#d.modelsConfig.write)
      throw new HttpError(503, "settings_read_only", "Model settings cannot be changed on this host.");
    const current = parseModelsConfig(await this.#d.modelsConfig.read().catch(() => undefined));
    await this.#d.runtime.ensureProviders?.().catch(() => undefined);
    const offered = new Set(this.#d.runtime.selectableModels());
    // A bare OpenAI id may name a model newer than the known list. With nothing offered (the gateway is down, or no
    // provider is connected yet) there is nothing to check against.
    if (
      input.default !== undefined &&
      input.default !== current.default &&
      input.default.includes("/") &&
      offered.size > 0 &&
      !offered.has(input.default)
    )
      throw new HttpError(
        400,
        "model_unavailable",
        "No connected provider offers that model. Choose one from the list.",
      );
    const next: ModelsConfig = {
      default: input.default ?? current.default,
      deadlines: { ...current.deadlines },
      overrides: this.#overridesWith(current.overrides, input.capabilities ?? {}),
    };
    for (const field of ["firstEventMs", "idleMs", "totalMs"] as const) {
      const value = input.deadlines?.[field];
      if (value !== undefined) next.deadlines[field] = value;
    }
    await this.#d.modelsConfig.write(next);
    this.#d.runtime.setModelOverrides(next.overrides);
    this.#d.onDefaultModel?.(next.default, offered);
    return this.#settings(next);
  }

  /** Applies a PUT's per-model patches to the saved overrides, refusing values the model cannot use. */
  #overridesWith(
    saved: Record<string, ModelOverride>,
    patches: NonNullable<UpdateModelSettingsRequest["capabilities"]>,
  ): Record<string, ModelOverride> {
    const out = { ...saved };
    for (const [id, patch] of Object.entries(patches)) {
      const own: ModelOverride = { ...out[id] };
      if (patch.contextWindow !== undefined) {
        if (patch.contextWindow === null) delete own.contextWindow;
        else if (validLimit(patch.contextWindow)) own.contextWindow = patch.contextWindow;
        else throw new HttpError(400, "bad_request", "Context window must be a whole number of tokens.");
      }
      if (patch.maxTokens !== undefined) {
        if (patch.maxTokens === null) delete own.maxTokens;
        else if (validLimit(patch.maxTokens)) own.maxTokens = patch.maxTokens;
        else throw new HttpError(400, "bad_request", "Max output tokens must be a whole number of tokens.");
      }
      // Both limits are checked against what applies after this change: a value the user did not set falls back to the
      // detected or built-in limit.
      const applied = this.#d.runtime.limits(id, own);
      const window = own.contextWindow ?? applied.contextWindow.value;
      const maxTokens = own.maxTokens ?? applied.maxTokens.value;
      if (window !== null && maxTokens !== null && maxTokens > window)
        throw new HttpError(400, "bad_request", "Max output tokens cannot be larger than the context window.");
      if (Object.keys(own).length > 0) out[id] = own;
      else delete out[id];
    }
    return out;
  }

  #settings(config: ModelsConfig): ModelSettingsResponse {
    // Offered models and any model with a saved override, so a model that is no longer offered can still be cleared.
    const ids = [...new Set([...this.#d.runtime.selectableModels(), ...Object.keys(config.overrides)])];
    return {
      default: config.default,
      deadlines: { ...config.deadlines },
      capabilities: ids.map((id) => this.#capability(id)),
    };
  }

  #capability(id: string): ModelCapability {
    const applied = this.#d.runtime.limits(id);
    return {
      id,
      contextWindow: applied.contextWindow,
      maxTokens: applied.maxTokens,
    };
  }
}
