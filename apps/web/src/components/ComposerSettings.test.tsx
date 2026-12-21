import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/test/render.tsx";
import type { Api } from "../api/client.ts";
import { navigate } from "../lib/route.ts";
import { ComposerSettings } from "./ComposerSettings.tsx";

describe("ComposerSettings", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));
  it("shows the agent's model and refreshes its label after returning from Settings", async () => {
    const getModels = vi.fn().mockResolvedValue({ default: "gpt-6.1-sol", models: ["local/tiny"] });
    render(
      <ComposerSettings
        api={{ getModels } as unknown as Api}
        agent={{ id: "a1", model: "local/tiny", homeModel: null, thinkingLevel: "off" } as never}
        session={{ profile: "standard" } as never}
        onPermissions={() => {}}
      />,
    );
    await waitFor(() => expect(getModels).toHaveBeenCalled());
    expect(screen.getByText("local/tiny")).toBeTruthy();
    getModels.mockResolvedValue({ default: "gpt-6.1-sol", models: ["local/tiny"], labels: { "local/tiny": "Tiny" } });
    act(() => navigate("/s/elsewhere"));
    await waitFor(() => expect(screen.getByText("Tiny")).toBeTruthy());
  });
});
