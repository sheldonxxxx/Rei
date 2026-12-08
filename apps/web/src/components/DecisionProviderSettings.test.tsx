import type { ProviderConnection, SaveProviderConnectionRequest } from "@rei/protocol";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DecisionProviderSettings } from "./DecisionProviderSettings.tsx";

it("lists decision connections separately and saves Cloudflare with the Clef model and native URL", async () => {
  const chat: ProviderConnection = {
    id: "custom-chat",
    kind: "openai-compatible",
    name: "My chat connection",
    auth: "api_key",
    connected: true,
    models: ["chat"],
  };
  const api = {
    getProviders: vi.fn().mockResolvedValue({ connections: [chat] }),
    removeProvider: vi.fn().mockResolvedValue(undefined),
    saveProvider: vi.fn(
      async (input: SaveProviderConnectionRequest): Promise<ProviderConnection> => ({
        id: "worker-ai",
        name: input.name,
        kind: input.kind,
        auth: "api_key",
        connected: true,
        decisionApi: input.decisionApi!,
        baseUrl: input.baseUrl!,
        models: input.models!,
      }),
    ),
  };
  render(<DecisionProviderSettings api={api} />);
  await screen.findByText("No decision providers connected.");
  expect(screen.queryByText(chat.name)).toBeNull();
  const selector = screen.getByRole("combobox", { name: "Provider" }) as HTMLSelectElement;
  expect(selector.value).toBe("systemone");
  fireEvent.change(selector, { target: { value: "cloudflare" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Cloudflare Clef" } });
  fireEvent.change(screen.getByLabelText("Workers AI account URL"), {
    target: { value: "https://api.cloudflare.com/client/v4/accounts/example/ai" },
  });
  fireEvent.change(screen.getByLabelText("API token"), { target: { value: "test-decision-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save decision provider" }));
  await screen.findByText("Saved Cloudflare Clef.");
  expect(api.saveProvider).toHaveBeenCalledWith({
    kind: "decision",
    name: "Cloudflare Clef",
    decisionApi: "cloudflare",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/example/ai",
    models: ["@cf/cloudflare/clef-flash"],
    apiKey: "test-decision-key",
  });
  expect(screen.getByText("worker-ai")).toBeTruthy();
});
