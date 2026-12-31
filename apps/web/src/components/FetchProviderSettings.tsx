import type { FetchProviderId, FetchSetupSettings } from "@rei/protocol";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldGroup, FieldLabel } from "@/components/primitives/field.tsx";
import { Input } from "@/components/primitives/input.tsx";
import type { Api } from "../api/client.ts";
import { describeError } from "../api/client.ts";
import { useDirtyBaseline, useReportUnsaved } from "../lib/unsaved.tsx";
import { ProviderOrderList } from "./ProviderOrderList.tsx";

const names: Record<FetchProviderId, string> = { reader: "Built-in reader", tinyfish: "TinyFish" };

/** What Save writes, apart from the key. */
const savedPart = ({ providers, providerOrder }: FetchSetupSettings) => ({
  providers: providerOrder.filter((id) => providers.includes(id)),
  providerOrder,
});

export function FetchProviderSettings({ api }: { api: Api }) {
  const [settings, setSettings] = useState<FetchSetupSettings | null>(null);
  const [key, setKey] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const { dirty, markSaved } = useDirtyBaseline(settings && { ...savedPart(settings), key: key.trim() });
  useReportUnsaved(dirty);
  const accept = useCallback(
    (value: FetchSetupSettings) => {
      setSettings(value);
      markSaved({ ...savedPart(value), key: "" });
    },
    [markSaved],
  );

  useEffect(() => {
    let active = true;
    void api.getFetchSetup().then(
      (value) => {
        if (active) accept(value);
      },
      (cause) => {
        if (active) setError(describeError(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [api, accept]);

  if (!settings)
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        Loading web fetch providers…
      </p>
    );

  const { providers, providerOrder, providerStatus } = settings;
  const firstReady = providerOrder.find(
    (id) => providers.includes(id) && providerStatus.some((entry) => entry.id === id && entry.configured),
  );
  const move = (id: FetchProviderId, destination: number) => {
    if (!providerOrder[destination]) return;
    setSettings((current) => {
      if (!current) return current;
      const next = current.providerOrder.filter((item) => item !== id);
      next.splice(destination, 0, id);
      return { ...current, providerOrder: next };
    });
    setNotice(`${names[id]} moved. Save changes to apply.`);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      const value = await api.saveFetchSetup({
        ...savedPart(settings),
        ...(key.trim() ? { apiKey: key.trim() } : {}),
      });
      accept(value);
      setKey("");
      setNotice("Saved");
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void save(event)}
      className="flex min-w-0 flex-col gap-4"
      aria-label="Web fetch fallback settings"
    >
      <div>
        <h3 className="m-0 text-base font-medium">Fetch order</h3>
        <p className="mt-1 mb-0 text-sm text-muted-foreground">
          Try enabled providers from top to bottom until one reads the page.
        </p>
      </div>
      <ProviderOrderList
        label="Web fetch providers in priority order"
        firstReady={firstReady}
        busy={busy}
        move={move}
        setEnabled={(id, enabled) => {
          setSettings(
            (current) =>
              current && {
                ...current,
                providers: enabled
                  ? [...new Set([...current.providers, id])]
                  : current.providers.filter((item) => item !== id),
              },
          );
          setNotice("");
        }}
        rows={providerOrder.map((id) => {
          const configured = providerStatus.some((entry) => entry.id === id && entry.configured);
          return {
            id,
            name: names[id],
            enabled: providers.includes(id),
            configured,
            status: configured ? "Configured" : "Needs setup",
            ...(id === "tinyfish"
              ? {
                  configuration: {
                    open,
                    controls: "fetch-config-tinyfish",
                    toggle: () => setOpen(!open),
                    fields: (
                      <FieldGroup id="fetch-config-tinyfish" className="mt-3 gap-3 border-t pt-3">
                        <Field>
                          <FieldLabel htmlFor="fetch-key-tinyfish">TinyFish API key</FieldLabel>
                          <Input
                            id="fetch-key-tinyfish"
                            type="password"
                            autoComplete="off"
                            value={key}
                            disabled={busy}
                            onChange={(event) => {
                              setKey(event.target.value);
                              setNotice("");
                            }}
                            placeholder="Leave blank to use a saved key"
                          />
                        </Field>
                        <p className="m-0 text-xs text-muted-foreground">
                          If you have no fetch key, Rei uses your saved TinyFish search key. Credentials stay in the
                          gateway.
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
        TinyFish receives public URLs and follows redirects on its service. Rei uses the built-in reader for local pages
        and to check redirects to other sites. Turn both providers off to stop new fetches.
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
