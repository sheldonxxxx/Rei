import {
  addMemoryLineRoute,
  checkEmbeddingSetupRoute,
  embeddingSetupRoute,
  historySearchRoute,
  memoryIndexRoute,
  memoryLineChangesRoute,
  memoryRoute,
  memorySetupRoute,
  rebuildMemoryIndexRoute,
  removeMemoryLineRoute,
  saveEmbeddingSetupRoute,
  saveMemorySetupRoute,
  storageDiagnosticsRoute,
  undoMemoryChangeRoute,
  updateMemoryLineRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { badRequest, HttpError, notFound } from "../util/errors.ts";
import { embeddingBase, validateProfile } from "./embedder.ts";
import { normaliseLine } from "./lines.ts";
import type { MemoryService } from "./service.ts";

const param = (c: Context, name: string): string => c.req.param(name) ?? "";

/** The Embeddings form, checked the same way by Test and Save. Anything the form got wrong is a 400. */
function embeddingSetupInput(
  input: import("@rei/protocol").SaveEmbeddingSetupSettings,
): import("@rei/protocol").SaveEmbeddingSetupSettings {
  if (input.provider !== "off") {
    try {
      if (input.profile || input.provider === "omlx")
        input.profile = validateProfile(input.profile) as NonNullable<typeof input.profile>;
      embeddingBase(input.baseUrl);
    } catch {
      throw badRequest("bad_request", "Enter a valid embedding URL and model settings.");
    }
    if (typeof input.apiModel !== "string" || !input.apiModel.trim())
      throw badRequest("bad_request", "Enter an embedding model ID.");
  }
  if (input.provider === "openai") {
    if (
      input.advanced &&
      (!Number.isInteger(input.advanced.contextTokens) ||
        input.advanced.contextTokens! < 1 ||
        typeof input.advanced.docTemplate !== "string" ||
        input.advanced.docTemplate.split("$" + "{t}").length !== 2 ||
        typeof input.advanced.queryTemplate !== "string" ||
        input.advanced.queryTemplate.split("$" + "{q}").length !== 2)
    )
      throw badRequest("bad_request", "Enter a positive token limit and keep one placeholder in each template.");
  }
  return input;
}

/** The Memory page and its settings: memory lines, history search, the search index and the embedding setup. */
export function memoryRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const memory = (): MemoryService => {
    if (!deps.memory) throw new HttpError(404, "not_found", "Memory is not available.");
    return deps.memory;
  };
  const you = { by: "user", sessionId: null } as const;
  mountRoute(app, memoryRoute, contract, () => memory().lines.response());
  mountRoute(app, addMemoryLineRoute, contract, (_c, { body }) =>
    memory().lines.add(
      { doc: body.doc, text: body.text, ...(body.agentId !== undefined ? { agentId: body.agentId } : {}) },
      you,
    ),
  );
  mountRoute(app, updateMemoryLineRoute, contract, (c, { body }) => {
    const { lines } = memory();
    const id = param(c, "id");
    const line = lines.line(id);
    if (!line) throw notFound("No such line.");
    // The same text is "still true": it moves the date and changes nothing else.
    return normaliseLine(body.text) === line.text ? lines.confirm(id, you) : lines.replace(id, body.text, you);
  });
  mountRoute(app, removeMemoryLineRoute, contract, (c) => memory().lines.remove(param(c, "id"), you));
  mountRoute(app, memoryLineChangesRoute, contract, (c) => ({ changes: memory().lines.changesOf(param(c, "id")) }));
  mountRoute(app, undoMemoryChangeRoute, contract, (c) => memory().lines.undo(param(c, "id")));
  mountRoute(app, historySearchRoute, contract, async (_c, { query }) => {
    const svc = memory();
    const { q, from, to, agent: agentId, limit } = query;
    if (from !== undefined && !Number.isFinite(from))
      throw badRequest("bad_query", "from must be a time in epoch milliseconds.");
    if (to !== undefined && !Number.isFinite(to))
      throw badRequest("bad_query", "to must be a time in epoch milliseconds.");
    if (agentId !== undefined && !svc.store.agents.getAgent(agentId))
      throw badRequest("unknown_agent", "That agent does not exist.");
    const hits = await svc.search({
      query: q ?? "",
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(agentId ? { agentId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return { hits, index: svc.history.status() };
  });
  mountRoute(app, memoryIndexRoute, contract, () => ({ index: memory().history.status() }));
  mountRoute(app, storageDiagnosticsRoute, contract, async () => {
    const service = memory();
    const files = deps.storage.registry.counts();
    return {
      files: {
        bucket: deps.storage.objects.bucket,
        pending: files.pending,
        ready: files.ready,
        deletePending: files.deletePending,
        failed: files.failed,
        readyBytes: files.readyBytes,
        lastError: files.lastError,
      },
      search: await service.history.diagnostics(),
    };
  });
  // Tests the connection exactly as the form has it, without saving anything; Save is enabled only after this passes.
  mountRoute(app, checkEmbeddingSetupRoute, contract, async (_c, { body }) => {
    if (!deps.providers) throw badRequest("unavailable", "Embedding settings need the gateway.");
    const input = embeddingSetupInput(body);
    if (input.provider === "off") throw badRequest("bad_request", "Choose oMLX or an OpenAI-compatible API to test.");
    const { dims } = await deps.providers.detectEmbedding(input);
    if (input.profile && input.profile.dims !== dims)
      throw badRequest(
        "embedding_failed",
        `The model returned ${dims} dimensions, but this profile expects ${input.profile.dims}.`,
      );
    return { ok: true as const, dims };
  });
  mountRoute(app, embeddingSetupRoute, contract, async () => {
    if (!deps.providers) throw badRequest("unavailable", "Embedding settings need the gateway.");
    const settings = await deps.providers.embeddingSettings();
    const existing = memory().history.embeddingInfo();
    return settings && !settings.profile && existing
      ? {
          ...settings,
          provider: existing.provider,
          profile: existing.profile as import("@rei/protocol").EmbeddingSetupSettings["profile"],
        }
      : settings;
  });
  let savingEmbedding = false;
  mountRoute(app, saveEmbeddingSetupRoute, contract, async (_c, { body }) => {
    if (savingEmbedding) throw badRequest("setup_busy", "Embedding settings are being saved. Try again.");
    savingEmbedding = true;
    try {
      if (!deps.providers) throw badRequest("unavailable", "Embedding settings need the gateway.");
      const input = embeddingSetupInput(body);
      if (input.provider === "openai") {
        const { dims } = await deps.providers.detectEmbedding(input);
        const model = input.apiModel.trim();
        input.profile = validateProfile(
          input.profile
            ? { ...input.profile, dims }
            : {
                id: model,
                repository: `${embeddingBase(input.baseUrl)}/${model}`,
                revision: "api-managed",
                quant: "provider-managed",
                pooling: "provider",
                dims,
                docTemplate: input.advanced?.docTemplate ?? "$" + "{t}",
                queryTemplate: input.advanced?.queryTemplate ?? "$" + "{q}",
                maxInputTokens: input.advanced?.contextTokens ?? 512,
                contextTokens: input.advanced?.contextTokens ?? 512,
              },
        ) as NonNullable<typeof input.profile>;
      }
      try {
        deps.providers.embeddingClient(input);
      } catch {
        throw badRequest("bad_request", "Invalid embedding model or vector profile.");
      }
      const saved = await deps.providers.saveEmbeddingSettings(input);
      await memory().history.configureEnabled(saved.provider !== "off", deps.providers.embeddingClient(saved));
      memory().store.db.run(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_setup', ?)",
        JSON.stringify(saved),
      );
      return saved;
    } finally {
      savingEmbedding = false;
    }
  });
  mountRoute(app, memorySetupRoute, contract, () => memory().history.setupSettings());
  mountRoute(app, saveMemorySetupRoute, contract, (_c, { body }) => memory().history.configureEnabled(body.enabled));
  mountRoute(app, rebuildMemoryIndexRoute, contract, () => ({ index: memory().history.rebuild() }));
}
