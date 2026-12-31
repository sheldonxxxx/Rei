import type { SaveSearchSetupSettings, SearchProviderId, SearchSetupSettings } from "@rei/protocol";
import { DEFAULT_SEARCH_MODEL, SEARCH_PROVIDER_IDS } from "@rei/protocol";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldGroup, FieldLabel } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { ProviderOrderList } from "./ProviderOrderList.tsx";

const names: Record<SearchProviderId, string> = {
  "codex-subscription": "ChatGPT / Codex",
  exa: "Exa (keyless)",
  "exa-api": "Exa (API key)",
  brave: "Brave",
  tavily: "Tavily",
  searxng: "SearXNG",
  tinyfish: "TinyFish",
};
/** Every provider in the order to try it: the saved order, then the ones it does not name. */
const orderOf = (settings: SearchSetupSettings | null): SearchProviderId[] => [
  ...new Set([...(settings?.providerOrder ?? settings?.providers ?? []), ...SEARCH_PROVIDER_IDS]),
];
/** What Save writes, apart from the keys. */
const savedPart = (settings: SearchSetupSettings) => {
  const providerOrder = orderOf(settings);
  return {
    providers: providerOrder.filter((id) => settings.providers.includes(id)),
    providerOrder,
    searxngUrl: settings.searxngUrl,
    codexModel: settings.codexModel ?? DEFAULT_SEARCH_MODEL,
  };
};

export function SearchProviderSettings({ api, onSaved }: { api: Api; onSaved: () => void }) {
  const [settings, setSettings] = useState<SearchSetupSettings | null>(null);
  const [keys, setKeys] = useState<NonNullable<SaveSearchSetupSettings["apiKeys"]>>({});
  const [expanded, setExpanded] = useState<SearchProviderId | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const typedKeys = Object.values(keys).filter(Boolean);
  const { dirty, markSaved } = useDirtyBaseline(settings && { ...savedPart(settings), typedKeys });
  useReportUnsaved(dirty);
  const accept = useCallback(
    (value: SearchSetupSettings) => {
      setSettings(value);
      markSaved({ ...savedPart(value), typedKeys: [] });
    },
    [markSaved],
  );
  useEffect(() => {
    let active = true;
    void api
      .getSearchSetup()
      .then((value) => {
        if (active) accept(value);
      })
      .catch((cause) => {
        if (active) setError(describeError(cause));
      });
    return () => {
      active = false;
    };
  }, [api, accept]);
  const providerOrder = orderOf(settings);
  const change = (patch: Partial<SearchSetupSettings>) => {
    setSettings((current) => (current ? { ...current, ...patch } : current));
    setNotice("");
  };
  const move = (id: SearchProviderId, destination: number) => {
    if (!providerOrder[destination]) return;
    const next = providerOrder.filter((item) => item !== id);
    next.splice(destination, 0, id);
    change({ providerOrder: next });
    setNotice(`${names[id]} moved. Save changes to apply.`);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!settings) return;
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      const value = await api.saveSearchSetup({
        ...savedPart(settings),
        ...(Object.values(keys).some(Boolean) ? { apiKeys: keys } : {}),
      });
      accept(value);
      setKeys({});
      setNotice("Saved");
      onSaved();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  if (!settings)
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        Loading search providers…
      </p>
    );
  const firstReady = providerOrder.find(
    (id) =>
      settings.providers.includes(id) &&
      settings.providerStatus?.some(
        (s) => s.id === id && s.configured && !(s.limitedUntil && s.limitedUntil > Date.now()),
      ),
  );
  return (
    <form
      onSubmit={(event) => void save(event)}
      className="flex min-w-0 flex-col gap-4"
      aria-label="Search fallback settings"
    >
      <div>
        <h3 className="m-0 text-base font-medium">Search order</h3>
        <p className="mt-1 mb-0 text-sm text-muted-foreground">
          Try enabled providers from top to bottom. Stop when one returns results.
        </p>
      </div>
      <ProviderOrderList
        label="Search providers in priority order"
        firstReady={firstReady}
        busy={busy}
        move={move}
        setEnabled={(id, enabled) =>
          change({
            providers: enabled
              ? [...new Set([...settings.providers, id])]
              : settings.providers.filter((value) => value !== id),
          })
        }
        rows={providerOrder.map((id) => {
          const enabled = settings.providers.includes(id);
          const readiness = settings.providerStatus?.find((item) => item.id === id);
          const keyId = id === "codex-subscription" || id === "exa" ? null : id === "exa-api" ? "exa" : id;
          const configured = id === "exa" || (readiness?.configured ?? false) || (id === "exa-api" && !!keys.exa);
          const limited = !!readiness?.limitedUntil && readiness.limitedUntil > Date.now();
          const state = !configured
            ? "Needs setup"
            : limited
              ? "Rate limited"
              : readiness?.lastError
                ? "Last attempt failed"
                : "Configured";
          return {
            id,
            name: names[id],
            enabled,
            configured,
            status: state,
            ...(id !== "exa"
              ? {
                  configuration: {
                    open: expanded === id,
                    controls: `search-config-${id}`,
                    toggle: () => setExpanded(expanded === id ? null : id),
                    fields: (
                      <FieldGroup id={`search-config-${id}`} className="mt-3 gap-3 border-t pt-3">
                        {id === "codex-subscription" && (
                          <>
                            <Field>
                              <FieldLabel htmlFor="search-model">Search model</FieldLabel>
                              <Input
                                id="search-model"
                                required
                                maxLength={100}
                                pattern="[a-zA-Z0-9._\-]+"
                                value={settings.codexModel ?? DEFAULT_SEARCH_MODEL}
                                onChange={(event) => change({ codexModel: event.target.value })}
                              />
                            </Field>
                            <p className="m-0 text-xs text-muted-foreground">
                              Uses your OpenAI connection signed in with ChatGPT. The selected model must support web
                              search on your account. <a href="/settings/providers">Manage connection</a>.
                            </p>
                          </>
                        )}
                        {id === "searxng" && (
                          <Field>
                            <FieldLabel htmlFor="search-searxng-url">SearXNG URL</FieldLabel>
                            <Input
                              id="search-searxng-url"
                              type="url"
                              value={settings.searxngUrl}
                              onChange={(event) => change({ searxngUrl: event.target.value })}
                              placeholder="https://search.example.com"
                            />
                          </Field>
                        )}
                        {keyId && (
                          <Field>
                            <FieldLabel htmlFor={`search-key-${id}`}>
                              {id === "searxng"
                                ? "Authentication (optional)"
                                : `${id === "exa-api" ? "Exa" : names[id]} API key`}
                            </FieldLabel>
                            <Input
                              id={`search-key-${id}`}
                              type="password"
                              autoComplete="off"
                              value={keys[keyId] ?? ""}
                              onChange={(event) => {
                                setKeys({ ...keys, [keyId]: event.target.value });
                                setNotice("");
                              }}
                              placeholder="Leave blank to keep a saved credential"
                            />
                          </Field>
                        )}
                        <p className="m-0 text-xs text-muted-foreground">
                          Configuration does not turn this provider on. Credentials stay in the gateway.
                        </p>
                      </FieldGroup>
                    ),
                  },
                }
              : {}),
          };
        })}
      />
      <p className="m-0 text-xs text-muted-foreground">
        Queries may be sent to each enabled provider until one succeeds. Providers that need setup or are rate limited
        are skipped. Turn every provider off to disable search.
      </p>
      {error && (
        <p role="alert" className="m-0 text-sm text-destructive">
          {error}
        </p>
      )}
      <p role="status" className="m-0 text-xs text-muted-foreground">
        {notice}
      </p>
      <Button type="submit" variant="outline" size="sm" disabled={busy}>
        {busy ? "Saving…" : "Save changes"}
      </Button>
    </form>
  );
}
