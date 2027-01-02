// The gateway process: `node src/main.ts`. Environment: REI_STANDIN (required: the stand-in token; REI_STANDIN_FILE names a file that holds it),
// REI_LOG_LEVEL (info), GATEWAY_PORT (8780), GATEWAY_DATA (/data), GATEWAY_HOST (0.0.0.0; a comma-separated list binds
// each address), GATEWAY_SHARED_LISTEN (host:port of the listener for outside callers; unset means none),
// GATEWAY_REI_BUDGET (JSON caps for Rei's own caller; unset means none), GATEWAY_CAPPED_CALL_MAX_MS (600000),
// GATEWAY_READER_URL (the shared reader, for POST /read; unset means none), GATEWAY_ALLOWED_UPSTREAMS (extra origins), GATEWAY_CONNECT_TIMEOUT_MS (30000), GATEWAY_MODEL_HEADER_TIMEOUT_MS (300000: header wait for a model call), GATEWAY_MODEL_IDLE_TIMEOUT_MS (900000: silence between model-call chunks), GATEWAY_IDLE_TIMEOUT_MS (60000),
// GATEWAY_TRANSCRIPTION_TIMEOUT_MS (900000: header wait, idle limit and ceiling for transcription providers). Web search (POST /search) is configured in the web
// app only: providers, an external SearXNG URL and every API key are saved settings (see node/search-setup.ts).
// MCP connectors and notifications: REI_VAPID_SUBJECT (Web Push `sub`, default https://example.com/), GATEWAY_MCP_DEV_HOSTS
// (hosts allowed over plain http, for local MCP servers; none by default), GATEWAY_MCP_CALL_TIMEOUT_MS (300000: idle
// timeout for one MCP tool call; 15000..600000), GATEWAY_MCP_MAX_TOTAL_TIMEOUT_MS (600000: total ceiling for one MCP
// tool call, progress included; at least GATEWAY_MCP_CALL_TIMEOUT_MS). The control plane's HTTP wait for these calls is
// REI_MCP_CALL_TIMEOUT_MS (655000 = 600000 max total + 20 s connect + 20 s tool listing + 15 s headroom; raise it with
// GATEWAY_MCP_MAX_TOTAL_TIMEOUT_MS). Their secrets live in <data>/secret/gateway-state.json.
import { serve } from "@hono/node-server";
import { classifyError, createLogger, parseLogLevel } from "@rei/logging";
import { nodeHttpFetch } from "@rei/network/node-http-fetch";
import { createFcmSender, readFcmAccount } from "./core/notify/fcm.ts";
import { createGatewayApps } from "./core/proxy.ts";
import { createRedactor } from "./core/redact.ts";
import { DEFAULT_PROVIDER_ORDER } from "./core/search/service.ts";
import { PiTokenSource } from "./node/auth.ts";
import { gatewayBackup } from "./node/backup.ts";
import { openCallLog } from "./node/calllog.ts";
import { codexAccess } from "./node/codex-auth.ts";
import { codexImages } from "./node/codex-images.ts";
import { codexImagesSetup } from "./node/codex-signin.ts";
import { loadConfig, resolveStandin } from "./node/config.ts";
import { FileCredentialStore } from "./node/credstore.ts";
import { modelsReader } from "./node/modelsfile.ts";
import { FileProviderManager } from "./node/providers.ts";
import { isPublicReadHost } from "./node/public-read-host.ts";
import { SearchSetup } from "./node/search-setup.ts";
import { FileSecretStore } from "./node/secretstore.ts";
import { subscriptionSearch } from "./node/subscription-search.ts";
import { attachGatewayVoiceWs } from "./node/voice-ws.ts";

process.umask(0o077); // every file the gateway creates is private to its user
const config = loadConfig();
const standin = resolveStandin(config);
const redactor = createRedactor();
redactor.add(standin);
const log = createLogger({
  service: "gateway",
  level: parseLogLevel(process.env.REI_LOG_LEVEL),
  redact: redactor.redact,
});

const store = new FileCredentialStore(config.credentialsFile);
const tokens = new PiTokenSource(store, redactor, { log });
await tokens.prime();
const providers = new FileProviderManager(config.providersFile, store);
const calls = openCallLog(config.callsDb, (cause) => log.error("calllog.open_failed", classifyError(cause)));
const pruneTimer = setInterval(() => {
  try {
    calls.prune();
  } catch (cause) {
    log.error("calllog.prune_failed", classifyError(cause));
  }
}, 3_600_000);
pruneTimer.unref();

const secrets = new FileSecretStore(config.secretsFile);

const searchSetup = await SearchSetup.load(secrets, {
  providers: [...DEFAULT_PROVIDER_ORDER],
  subscription: subscriptionSearch(store, tokens, (value) => redactor.add(value)),
  keys: async () => null, // keys are saved settings; SearchSetup reads them
});
const apps = createGatewayApps({
  standin,
  ...(config.reiBudget ? { reiBudget: config.reiBudget } : {}),
  cappedCallMaxMs: config.cappedCallMaxMs,
  setupSearch: searchSetup,
  codexImages: codexImages(codexAccess(new FileCredentialStore(config.codexCredentialsFile), redactor)),
  codexImagesSetup: codexImagesSetup(new FileCredentialStore(config.codexCredentialsFile)),
  ...(config.embeddingUrl && config.embeddingModel
    ? {
        embedding: {
          baseUrl: config.embeddingUrl,
          apiModel: config.embeddingModel,
        },
      }
    : {}),
  tokens,
  providers,
  calls,
  models: modelsReader(config.modelsFile),
  version: config.version,
  upstreams: config.upstreams,
  redactor,
  log,
  connectTimeoutMs: config.connectTimeoutMs,
  modelHeaderTimeoutMs: config.modelHeaderTimeoutMs,
  modelIdleTimeoutMs: config.modelIdleTimeoutMs,
  idleTimeoutMs: config.idleTimeoutMs,
  transcriptionTimeoutMs: config.transcriptionTimeoutMs,
  secrets,
  backup: gatewayBackup({
    dataDir: config.dataDir,
    secretDir: config.secretDir,
    modelsFile: config.modelsFile,
    calls,
    version: config.version,
  }),
  ...(config.readerUrl ? { reader: { url: config.readerUrl } } : {}),
  mcp: {
    devHosts: config.mcpDevHosts,
    callTimeoutMs: config.mcpCallTimeoutMs,
    maxTotalTimeoutMs: config.mcpMaxTotalTimeoutMs,
    fetch: nodeHttpFetch,
  },
  vapidSubject: config.vapidSubject,
  ...(config.fcmServiceAccount
    ? { fcm: createFcmSender(await readFcmAccount(config.fcmServiceAccount), fetch, Date.now) }
    : {}),
  search: searchSetup.config,
  isPublicReadHost,
});

const recoverConnectors = () => {
  void apps.recoverConnectors().catch((cause: unknown) => log.error("mcp.recovery_failed", classifyError(cause)));
};
recoverConnectors();
const recoveryTimer = setInterval(recoverConnectors, 15_000);
recoveryTimer.unref();

// The full app on every internal address, and the app for outside callers on its own address when one is set.
const listeners = [
  ...config.hosts.map((host) => ({ kind: "internal", app: apps.internal, host, port: config.port })),
  ...(config.sharedListen ? [{ kind: "shared", app: apps.shared, ...config.sharedListen }] : []),
];
const servers = listeners.map(({ kind, app, host, port }) => {
  const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    log.info("gateway.listening", {
      version: config.version,
      listener: kind,
      address: info.address,
      port: info.port,
      upstreams: config.upstreams.length,
    });
  });
  const closeVoice = kind === "internal" ? attachGatewayVoiceWs(server, apps.voice) : () => {};
  return { server, closeVoice };
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    log.info("gateway.stopping", { signal });
    clearInterval(pruneTimer);
    clearInterval(recoveryTimer);
    for (const { server, closeVoice } of servers) {
      closeVoice();
      server.close();
      if ("closeAllConnections" in server) server.closeAllConnections();
    }
    calls.close();
    process.exit(0);
  });
}
