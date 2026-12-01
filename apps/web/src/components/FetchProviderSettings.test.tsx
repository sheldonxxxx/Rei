import type { FetchSetupSettings, SaveFetchSetupSettings } from "@rei/protocol";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { Api } from "../api/client.ts";
import { FetchProviderSettings } from "./FetchProviderSettings.tsx";

it("loads the configured chain, reorders it by keyboard, and saves the switches and TinyFish key", async () => {
  const value: FetchSetupSettings = {
    providers: ["reader"],
    providerOrder: ["reader", "tinyfish"],
    providerStatus: [
      { id: "reader", configured: true },
      { id: "tinyfish", configured: false },
    ],
  };
  const api = {
    getFetchSetup: vi.fn().mockResolvedValue(value),
    saveFetchSetup: vi.fn(async (input: SaveFetchSetupSettings) => ({
      providers: input.providers,
      providerOrder: input.providerOrder,
      providerStatus: [
        { id: "reader", configured: true },
        { id: "tinyfish", configured: true },
      ],
    })),
  };
  render(<FetchProviderSettings api={api as unknown as Api} />);
  const list = await screen.findByRole("list", { name: "Web fetch providers in priority order" });
  const names = () =>
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.getAttribute("aria-label"));
  expect(names()).toEqual(["Built-in reader", "TinyFish"]);
  fireEvent.keyDown(screen.getByRole("button", { name: "Drag TinyFish to reorder" }), { key: "ArrowUp" });
  expect(names()).toEqual(["TinyFish", "Built-in reader"]);
  fireEvent.click(screen.getByRole("switch", { name: "Enable TinyFish" }));
  fireEvent.click(screen.getByRole("switch", { name: "Enable Built-in reader" }));
  fireEvent.click(screen.getByRole("button", { name: "Configure TinyFish" }));
  const field = screen.getByLabelText("TinyFish API key") as HTMLInputElement;
  expect(field.type).toBe("password");
  fireEvent.change(field, { target: { value: "fixture-fish-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved"));
  expect(api.saveFetchSetup).toHaveBeenCalledWith({
    providers: ["tinyfish"],
    providerOrder: ["tinyfish", "reader"],
    apiKey: "fixture-fish-key",
  });
  expect(field.value).toBe("");
  expect(within(screen.getByRole("listitem", { name: "TinyFish" })).getByText("First available")).toBeTruthy();
});
