import type { CustomEndpointApi, ModelLimits, ProviderConnection, SaveProviderConnectionRequest } from "@rei/protocol";
import { GEMINI_BASE_URL, isChatProviderKind, OPENCODE_GO_BASE_URL } from "@rei/protocol";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldDescription } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import { Label } from "@/components/primitives/label.tsx";
import { NativeSelect } from "@/components/primitives/native-select.tsx";
import { TagInput } from "@/components/primitives/tag-input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { useOpenAiOAuth } from "../lib/useOpenAiOAuth.ts";
import { ConfirmDialog } from "./dialogParts.tsx";
import { Modal } from "./Modal.tsx";
import { PageShell } from "./PageShell.tsx";

type ProviderApi = Pick<
  Api,
  | "getProviders"
  | "scanProviderModels"
  | "saveProvider"
  | "removeProvider"
  | "startOpenAiOAuth"
  | "getOpenAiOAuthStatus"
  | "submitOpenAiOAuthCallback"
  | "cancelOpenAiOAuth"
>;
type Kind = Exclude<SaveProviderConnectionRequest["kind"], "decision" | "transcription">;
/** The picker also offers OpenCode Go, a preset for a fixed OpenAI-compatible endpoint. */
type ProviderChoice = Kind | "opencode-go";
const isOpenCodeGo = (row: ProviderConnection) =>
  row.kind === "openai-compatible" && row.baseUrl === OPENCODE_GO_BASE_URL;

/** Model provider credentials are written directly to the policy gateway and never returned to the browser. */
export function ProvidersPage({
  api,
  embedded = false,
  onChanged,
  description,
  editId,
}: {
  api: ProviderApi;
  embedded?: boolean;
  description?: string;
  onChanged?: () => void;
  /** Opens this provider's editor once the list loads (a link from the Images tab). */
  editId?: string | null;
}) {
  const [rows, setRows] = useState<ProviderConnection[]>([]);
  const [choice, setChoice] = useState<ProviderChoice>("openai");
  const kind: Kind = choice === "opencode-go" ? "openai-compatible" : choice;
  const go = choice === "opencode-go";
  const [editingId, setEditingId] = useState<string | null>(null);
  const [originalAuth, setOriginalAuth] = useState<"api_key" | "oauth" | null>(null);
  const [name, setName] = useState("OpenAI");
  const [baseUrl, setBaseUrl] = useState("");
  const [endpointApi, setEndpointApi] = useState<CustomEndpointApi>("chat");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  // A Gemini provider's image models, and the models its key reaches that are neither chat nor image models.
  const [imageModels, setImageModels] = useState<string[]>([]);
  const [otherModels, setOtherModels] = useState<string[]>([]);
  // Limits the provider reported on the last scan; saved with the model IDs so the server keeps them.
  const [modelInfo, setModelInfo] = useState<Record<string, ModelLimits> | undefined>(undefined);
  const [auth, setAuth] = useState<"api_key" | "oauth">("oauth");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [oauthInstructionsOpen, setOauthInstructionsOpen] = useState(false);
  const [formBusy, setBusy] = useState(false);
  const [scanResult, setScanResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ProviderConnection | null>(null);
  // What Save would write. A ChatGPT sign-in has no Save, so its form holds nothing to lose.
  const { dirty, markSaved } = useDirtyBaseline(
    { name, baseUrl, endpointApi, models, imageModels, apiKey },
    { name: "OpenAI", baseUrl: "", endpointApi: "chat", models: [], imageModels: [], apiKey: "" },
  );
  useReportUnsaved(dirty && !(kind === "openai" && auth === "oauth"));

  const listGeneration = useRef(0);
  const active = useRef(false);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const reload = async () => {
    const mine = ++listGeneration.current;
    const result = await api.getProviders();
    if (!active.current || mine !== listGeneration.current) return;
    setRows(result.connections.filter((row) => isChatProviderKind(row.kind)));
    changed.current?.();
  };
  const oauth = useOpenAiOAuth(api, setError, reload);
  const busy = formBusy || oauth.busy;
  useEffect(() => {
    active.current = true;
    const mine = ++listGeneration.current;
    void api
      .getProviders()
      .then((providers) => {
        if (active.current && mine === listGeneration.current)
          setRows(providers.connections.filter((row) => isChatProviderKind(row.kind)));
      })
      .catch((e) => {
        if (active.current && mine === listGeneration.current) setError(describeError(e));
      });
    return () => {
      active.current = false;
      listGeneration.current++;
    };
  }, [api]);

  const choose = (next: ProviderChoice) => {
    setEditingId(null);
    setOriginalAuth(null);
    setChoice(next);
    setAuth(next === "openai" ? "oauth" : "api_key");
    const fresh = {
      name:
        next === "openai"
          ? "OpenAI"
          : next === "opencode-go"
            ? "OpenCode Go"
            : next === "gemini"
              ? "Gemini"
              : "My endpoint",
      baseUrl: next === "opencode-go" ? OPENCODE_GO_BASE_URL : next === "gemini" ? GEMINI_BASE_URL : "",
    };
    markSaved({ ...fresh, endpointApi: "chat", models: [], imageModels: [], apiKey: "" });
    setName(fresh.name);
    setApiKey("");
    setBaseUrl(fresh.baseUrl);
    setEndpointApi("chat");
    setModels([]);
    setImageModels([]);
    setOtherModels([]);
    setModelInfo(undefined);
    setScanResult(null);
  };
  const edit = (row: ProviderConnection) => {
    setEditingId(row.id);
    setOriginalAuth(row.auth);
    if (isChatProviderKind(row.kind)) setChoice(isOpenCodeGo(row) ? "opencode-go" : row.kind);
    setName(row.name);
    setAuth(row.auth);
    setBaseUrl(row.baseUrl ?? "");
    setEndpointApi(row.api ?? "chat");
    setModels(row.models);
    setImageModels(row.imageModels ?? []);
    markSaved({
      name: row.name,
      baseUrl: row.baseUrl ?? "",
      endpointApi: row.api ?? "chat",
      models: row.models,
      imageModels: row.imageModels ?? [],
      apiKey: "",
    });
    setOtherModels([]);
    setModelInfo(undefined);
    setScanResult(null);
    setApiKey("");
    setError(null);
  };
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (!editId || opened.current === editId) return;
    const row = rows.find((entry) => entry.id === editId);
    if (!row) return;
    opened.current = editId;
    edit(row);
  });
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.saveProvider({
        ...(editingId ? { id: editingId } : {}),
        name,
        kind,
        ...(kind === "openai" ? { auth } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(kind === "openai-compatible"
          ? {
              baseUrl,
              api: endpointApi,
              models,
              ...(modelInfo ? { modelInfo } : {}),
            }
          : {}),
        ...(kind === "gemini" ? { baseUrl, models, imageModels, ...(modelInfo ? { modelInfo } : {}) } : {}),
      });
      if (saved?.replacedModels?.length) {
        const to = saved.replacedModels[0]?.to;
        setNotice(
          `${saved.replacedModels.map((entry) => entry.from).join(", ")} ${saved.replacedModels.length === 1 ? "was" : "were"} removed from the list, so agents and defaults that used ${saved.replacedModels.length === 1 ? "it" : "them"} now use ${to}.`,
        );
      }
      const emptyUrl = go ? OPENCODE_GO_BASE_URL : kind === "gemini" ? GEMINI_BASE_URL : "";
      markSaved({ name, baseUrl: emptyUrl, endpointApi: "chat", models: [], imageModels: [], apiKey: "" });
      setApiKey("");
      setBaseUrl(emptyUrl);
      setEndpointApi("chat");
      setModels([]);
      setImageModels([]);
      setOtherModels([]);
      setScanResult(null);
      setModelInfo(undefined);
      setEditingId(null);
      setOriginalAuth(null);
      await reload();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const scan = async () => {
    setBusy(true);
    setError(null);
    setScanResult(null);
    try {
      const result = await api.scanProviderModels({
        baseUrl,
        ...(editingId ? { id: editingId } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(kind === "gemini" ? { kind } : {}),
      });
      setModels(result.models);
      setModelInfo(result.modelInfo);
      if (kind === "gemini") {
        setImageModels(result.imageModels ?? []);
        setOtherModels(result.otherModels ?? []);
      }
      const found = result.models.length + (kind === "gemini" ? (result.imageModels?.length ?? 0) : 0);
      setScanResult(found ? `Found ${found} models. Review the IDs before saving.` : "No models found.");
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const submitCallback = async () => {
    if (await oauth.submit(callbackUrl)) setCallbackUrl("");
  };
  const remove = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.removeProvider(id);
      setRemoving(null);
      if (editingId === id) choose("openai");
      await reload();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  const cancelOAuth = async () => {
    if (await oauth.cancel()) setCallbackUrl("");
  };

  const content = (
    <>
      <p className="m-0 mb-5 text-sm text-muted-foreground">
        {description ??
          (embedded
            ? "Connect a provider, then choose the default model for new agents below."
            : "Connect a provider, then choose models in Settings → Models.")}
      </p>
      <section className="divide-y rounded-2xl border" aria-label="Saved providers">
        {rows.length === 0 && <p className="m-0 p-4 text-sm text-muted-foreground">No providers connected yet.</p>}
        {rows.map((row) => (
          <div key={row.id} className="flex flex-wrap items-center gap-3 p-4">
            <div className="min-w-24 flex-1">
              <p className="m-0 truncate text-sm font-medium">{row.name}</p>
              <p className="m-0 mt-1 text-xs text-muted-foreground">
                {isOpenCodeGo(row)
                  ? `OpenCode Go · opencode.ai · ${row.api === "responses" ? "Responses" : "Chat Completions"}`
                  : row.kind === "gemini"
                    ? `Gemini · ${row.models.length} chat, ${row.imageModels?.length ?? 0} image models`
                    : row.kind === "openai-compatible"
                      ? row.baseUrl
                      : `OpenAI · ${row.auth === "oauth" ? "ChatGPT" : "API key"}`}
              </p>
            </div>
            <span
              className={`rounded-full px-2 py-1 text-xs ${row.connected ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground"}`}
            >
              {row.connected ? "Connected" : "Needs setup"}
            </span>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => edit(row)}>
              Edit
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setError(null);
                setRemoving(row);
              }}
            >
              Remove
            </Button>
          </div>
        ))}
      </section>
      {notice && (
        <p role="status" className="m-0 mt-4 rounded-2xl bg-muted/50 p-3 text-sm">
          {notice}
        </p>
      )}
      <form className="mt-6 grid gap-4 rounded-2xl border p-4" onSubmit={(e) => void save(e)}>
        <h2 className="m-0 text-sm font-medium">{editingId ? "Edit provider" : "Add provider"}</h2>
        <fieldset className="grid min-w-0 gap-4 border-0 p-0">
          <legend className="mb-3 flex items-center gap-2 text-sm font-medium">
            <span className="flex size-6 items-center justify-center rounded-full bg-primary/10 text-xs text-primary">
              1
            </span>
            Choose a provider
          </legend>
          <Field className="gap-2">
            <Label htmlFor="provider-kind">Provider</Label>
            <NativeSelect
              id="provider-kind"
              value={choice}
              disabled={busy || !!editingId}
              onChange={(e) => choose(e.target.value as ProviderChoice)}
            >
              <option value="openai">OpenAI</option>
              <option value="opencode-go">OpenCode Go</option>
              <option value="gemini">Gemini</option>
              <option value="openai-compatible">Custom OpenAI-compatible endpoint</option>
            </NativeSelect>
          </Field>
          <Field className="gap-2">
            <Label htmlFor="provider-name">Name</Label>
            <Input
              id="provider-name"
              value={name}
              maxLength={80}
              required
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        </fieldset>
        <fieldset className="grid min-w-0 gap-4 border-0 border-t p-0 pt-4">
          <legend className="mb-3 flex items-center gap-2 text-sm font-medium">
            <span className="flex size-6 items-center justify-center rounded-full bg-primary/10 text-xs text-primary">
              2
            </span>
            Connect your account
          </legend>
          <p className="m-0 text-xs text-muted-foreground">
            {kind === "openai"
              ? "Use an OpenAI API key or sign in with your ChatGPT subscription."
              : go
                ? "Paste your OpenCode Go API key, then choose the API your models use. Go serves both at its fixed base URL."
                : kind === "gemini"
                  ? "Paste a Google AI Studio API key. One key serves chat, audio input and images."
                  : "Enter your endpoint URL and API key, if required."}
          </p>
          {kind === "openai" && (
            <Field className="gap-2">
              <Label htmlFor="provider-auth">Sign-in method</Label>
              <NativeSelect
                id="provider-auth"
                value={auth}
                disabled={busy}
                onChange={(e) => setAuth(e.target.value as "api_key" | "oauth")}
              >
                <option value="oauth">Use ChatGPT subscription</option>
                <option value="api_key">OpenAI API key</option>
              </NativeSelect>
            </Field>
          )}
          {kind === "openai" && auth === "oauth" && (
            <div className="grid gap-3 rounded-2xl bg-muted/50 p-3">
              {!oauth.pending ? (
                <Button
                  type="button"
                  className="w-fit"
                  disabled={busy}
                  data-oai-siwc-button
                  onClick={() => setOauthInstructionsOpen(true)}
                >
                  Use ChatGPT subscription
                </Button>
              ) : (
                <>
                  <a className="w-fit text-sm underline" href={oauth.authorizationUrl} target="_blank" rel="noreferrer">
                    OpenAI sign-in page
                  </a>
                  <p className="m-0 text-xs text-muted-foreground">
                    Complete sign-in. If the browser cannot reach Rei’s local callback, paste the full redirect URL
                    below.
                  </p>
                  <Field className="gap-2">
                    <Label htmlFor="provider-oauth-callback">Redirect URL</Label>
                    <Input
                      id="provider-oauth-callback"
                      type="url"
                      value={callbackUrl}
                      placeholder="http://127.0.0.1:1455/auth/callback?..."
                      disabled={busy}
                      onChange={(e) => setCallbackUrl(e.target.value)}
                    />
                  </Field>
                  <div className="flex gap-2">
                    <Button type="button" disabled={busy || !callbackUrl} onClick={() => void submitCallback()}>
                      Finish sign-in
                    </Button>
                    <Button type="button" variant="ghost" disabled={busy} onClick={() => void cancelOAuth()}>
                      Cancel
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          {kind === "openai-compatible" && (
            <>
              <Field className="gap-2">
                <Label htmlFor="provider-url">Base URL</Label>
                <Input
                  id="provider-url"
                  type="url"
                  value={baseUrl}
                  placeholder="https://api.example.com/v1"
                  required
                  readOnly={go}
                  disabled={busy}
                  onChange={(e) => setBaseUrl(e.target.value)}
                />
                <FieldDescription>
                  {go
                    ? "OpenCode Go's fixed endpoint. Requests go to /chat/completions or /responses."
                    : "Use an HTTP or HTTPS URL without credentials, query parameters or fragments."}
                </FieldDescription>
              </Field>
              <Field className="gap-2">
                <Label htmlFor="provider-api">API</Label>
                <NativeSelect
                  id="provider-api"
                  value={endpointApi}
                  disabled={busy}
                  onChange={(e) => setEndpointApi(e.target.value as CustomEndpointApi)}
                >
                  <option value="chat">Chat Completions</option>
                  <option value="responses">Responses</option>
                </NativeSelect>
                <FieldDescription>
                  {go
                    ? "Go’s open models such as deepseek-v4.1-flash use Chat Completions; its GPT models use Responses."
                    : "Most OpenAI-compatible servers use Chat Completions. Choose Responses only if the endpoint supports the Responses API at /responses."}
                </FieldDescription>
              </Field>
            </>
          )}
          {!(kind === "openai" && auth === "oauth") && (
            <Field className="gap-2">
              <Label htmlFor="provider-key">
                {kind === "openai"
                  ? "OpenAI API key"
                  : go
                    ? "OpenCode Go API key"
                    : kind === "gemini"
                      ? "AI Studio API key"
                      : "API key (optional)"}
              </Label>
              <Input
                id="provider-key"
                type="password"
                autoComplete="new-password"
                value={apiKey}
                disabled={busy}
                required={(kind !== "openai-compatible" || go) && (!editingId || originalAuth !== "api_key")}
                onChange={(e) => setApiKey(e.target.value)}
              />
              {editingId && originalAuth === "api_key" && (
                <FieldDescription>Leave blank to keep the current key.</FieldDescription>
              )}
              {editingId && originalAuth === "oauth" && kind === "openai" && (
                <FieldDescription>Enter an API key to switch from ChatGPT sign-in.</FieldDescription>
              )}
            </Field>
          )}
        </fieldset>
        {kind === "openai-compatible" && (
          <fieldset className="grid min-w-0 gap-4 border-0 border-t p-0 pt-4">
            <legend className="mb-3 flex items-center gap-2 text-sm font-medium">
              <span className="flex size-6 items-center justify-center rounded-full bg-primary/10 text-xs text-primary">
                3
              </span>
              Find your models
            </legend>
            <Field className="gap-2">
              <Label htmlFor="provider-models">Model IDs</Label>
              <TagInput
                id="provider-models"
                value={models}
                onChange={setModels}
                placeholder="Type a model ID and press Enter"
                disabled={busy}
              />
              <FieldDescription>
                Scan after entering your URL and key, or type model IDs and press Enter. Requests use{" "}
                {endpointApi === "responses" ? "Responses" : "Chat Completions"}.
              </FieldDescription>
              <Button
                type="button"
                variant="secondary"
                className="w-fit"
                disabled={busy || !baseUrl.trim()}
                onClick={() => void scan()}
              >
                Scan models
              </Button>
              {scanResult && (
                <p role="status" className="m-0 text-xs text-muted-foreground">
                  {scanResult}
                </p>
              )}
            </Field>
          </fieldset>
        )}
        {kind === "gemini" && (
          <fieldset className="grid min-w-0 gap-4 border-0 border-t p-0 pt-4">
            <legend className="mb-3 flex items-center gap-2 text-sm font-medium">
              <span className="flex size-6 items-center justify-center rounded-full bg-primary/10 text-xs text-primary">
                3
              </span>
              Find your models
            </legend>
            <Button
              type="button"
              variant="secondary"
              className="w-fit"
              disabled={busy || (!apiKey && !editingId)}
              onClick={() => void scan()}
            >
              Scan models
            </Button>
            {scanResult && (
              <p role="status" className="m-0 text-xs text-muted-foreground">
                {scanResult}
              </p>
            )}
            <Field className="gap-2">
              <Label htmlFor="provider-models">Chat models</Label>
              <TagInput
                id="provider-models"
                value={models}
                onChange={setModels}
                placeholder="Type a model ID and press Enter"
                disabled={busy}
              />
              <FieldDescription>Used for chat and, where you turn it on, audio input.</FieldDescription>
            </Field>
            <Field className="gap-2">
              <Label htmlFor="provider-image-models">Image models</Label>
              <TagInput
                id="provider-image-models"
                value={imageModels}
                onChange={setImageModels}
                placeholder="Type a model ID and press Enter"
                disabled={busy}
              />
              <FieldDescription>Choose which one agents use in Settings → Providers → Images.</FieldDescription>
            </Field>
            {otherModels.length > 0 && (
              <p className="m-0 text-xs text-muted-foreground">
                Also reachable with this key, but not used by Rei: {otherModels.join(", ")}. Type an ID into a list
                above to use it anyway.
              </p>
            )}
          </fieldset>
        )}
        {error && (
          <p className="m-0 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          {!(kind === "openai" && auth === "oauth") && (
            <Button type="submit" className="w-fit" disabled={busy}>
              {editingId ? "Save changes" : "Save connection"}
            </Button>
          )}
          {editingId && (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => choose("openai")}>
              Cancel
            </Button>
          )}
        </div>
      </form>
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          description={
            <p>
              Rei forgets this connection and its {removing.auth === "oauth" ? "ChatGPT sign-in" : "API key"}. To use
              its models again you have to connect it again. This can't be undone.
            </p>
          }
          error={error}
          busy={busy}
          confirmLabel="Remove provider"
          busyLabel="Removing…"
          onCancel={() => {
            setRemoving(null);
            setError(null);
          }}
          onConfirm={() => void remove(removing.id)}
        />
      )}
      <Modal
        open={oauthInstructionsOpen}
        title="Before you sign in"
        onClose={() => setOauthInstructionsOpen(false)}
        bodyClassName="flex flex-col gap-4"
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setOauthInstructionsOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                setOauthInstructionsOpen(false);
                void oauth.start();
              }}
            >
              Continue to ChatGPT
            </Button>
          </>
        }
      >
        <ol aria-label="ChatGPT sign-in steps" className="m-0 grid list-none gap-4 p-0">
          <li className="flex items-start gap-3">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
              1
            </span>
            <div className="grid gap-1">
              <p className="m-0 text-sm font-medium">Sign in to ChatGPT</p>
              <p className="m-0 text-sm text-muted-foreground">Continue opens ChatGPT in a new tab. Sign in there.</p>
            </div>
          </li>
          <li className="flex items-start gap-3">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
              2
            </span>
            <div className="grid gap-1">
              <p className="m-0 text-sm font-medium">Copy the callback</p>
              <p className="m-0 text-sm text-muted-foreground">
                If the final page cannot connect, copy its full URL from the address bar, including the question mark
                and everything after it.
              </p>
            </div>
          </li>
          <li className="flex items-start gap-3">
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-medium text-primary">
              3
            </span>
            <div className="grid gap-1">
              <p className="m-0 text-sm font-medium">Return to Rei</p>
              <p className="m-0 text-sm text-muted-foreground">
                Paste the URL into Redirect URL, then choose Finish sign-in.
              </p>
            </div>
          </li>
        </ol>
        <p className="m-0 text-sm text-muted-foreground">
          If sign-in returns automatically, Rei will finish connecting in the background.
        </p>
      </Modal>
    </>
  );
  return embedded ? content : <PageShell title="Providers">{content}</PageShell>;
}
