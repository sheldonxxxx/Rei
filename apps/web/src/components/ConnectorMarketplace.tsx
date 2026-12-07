import type { Connector } from "@rei/protocol";
import { Badge } from "@/components/primitives/badge.tsx";
import { Button } from "@/components/primitives/button.tsx";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/primitives/item.tsx";
import { type CatalogConnector, CONNECTOR_CATALOG, matchesCatalogUrl } from "../lib/connector-catalog.ts";
import { connectorHref } from "../lib/route.ts";

const ACCOUNT_STATUS: Record<Connector["status"], string> = {
  connected: "Connected",
  needs_auth: "Needs sign-in",
  error: "Error",
};

export function ConnectorMarketplace({
  connectors,
  disabled,
  onSelect,
}: {
  connectors: Connector[] | null;
  disabled: boolean;
  onSelect: (entry: CatalogConnector) => void;
}) {
  return (
    <section aria-label="Browse connectors" className="flex min-w-0 flex-col gap-3">
      <h4 className="text-sm font-medium">Browse connectors</h4>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        {CONNECTOR_CATALOG.map((entry) => {
          const accounts = connectors?.filter((connector) => matchesCatalogUrl(connector.url, entry)) ?? [];
          const existing = accounts[0];
          return (
            <Item key={entry.id} variant="outline" className="min-w-0 flex-col items-stretch">
              <ItemContent>
                <ItemTitle>{entry.name}</ItemTitle>
                <ItemDescription>{entry.publisher}</ItemDescription>
              </ItemContent>
              <p className="m-0 text-sm text-muted-foreground">{entry.description}</p>
              {entry.id === "gmail" && accounts.length > 0 && (
                <ul aria-label="Gmail accounts" className="m-0 flex min-w-0 list-none flex-col border-t p-0">
                  {accounts.map((account) => (
                    <li key={account.id} className="border-b">
                      <a
                        href={connectorHref(account.id)}
                        aria-label={
                          account.status === "needs_auth" ? `Finish ${account.name} setup` : `Manage ${account.name}`
                        }
                        className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 py-2 text-sm"
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]">{account.name}</span>
                        <Badge variant="secondary">{ACCOUNT_STATUS[account.status]}</Badge>
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-auto flex flex-wrap items-center gap-3">
                {entry.id !== "gmail" && existing ? (
                  <Button asChild variant="outline" size="sm">
                    <a href={connectorHref(existing.id)}>Manage {entry.name}</a>
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || !connectors}
                    onClick={() => onSelect(entry)}
                  >
                    {entry.id === "gmail" && existing ? "Add Gmail account" : `Set up ${entry.name}`}
                  </Button>
                )}
                <a
                  className="text-xs text-muted-foreground underline underline-offset-4"
                  href={entry.docsUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {entry.name} setup guide
                </a>
              </div>
            </Item>
          );
        })}
      </div>
    </section>
  );
}
