import { GMAIL_MCP_URL } from "@rei/protocol";

export const GMAIL_CONNECTOR = {
  id: "gmail",
  name: "Gmail",
  publisher: "Google",
  description: "Search email threads and create drafts.",
  url: GMAIL_MCP_URL,
  docsUrl: "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server",
} as const;

export const GITHUB_CONNECTOR = {
  id: "github",
  name: "GitHub",
  publisher: "GitHub",
  description: "Work with repositories, issues, and pull requests.",
  url: "https://api.githubcopilot.com/mcp/",
  docsUrl: "https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md#oauth-support-on-github",
} as const;

/** Curated first-party MCP endpoints. Each entry uses the shared named-account setup. */
export const CONNECTOR_CATALOG = [
  {
    id: "notion",
    name: "Notion",
    publisher: "Notion",
    description: "Search and update pages in your workspace.",
    url: "https://mcp.notion.com/mcp",
    docsUrl: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
  },
  GMAIL_CONNECTOR,
  GITHUB_CONNECTOR,
] as const;

export type CatalogConnector = (typeof CONNECTOR_CATALOG)[number];

/** Treat the optional trailing slash as the same endpoint, without trusting a matching name or host. */
export function matchesCatalogUrl(url: string, entry: CatalogConnector): boolean {
  try {
    const actual = new URL(url);
    const expected = new URL(entry.url);
    return (
      actual.origin === expected.origin &&
      actual.pathname.replace(/\/$/, "") === expected.pathname.replace(/\/$/, "") &&
      actual.search === "" &&
      actual.hash === "" &&
      actual.username === "" &&
      actual.password === ""
    );
  } catch {
    return false;
  }
}
