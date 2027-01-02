import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { currentRoute, navigate, onNavigationGuard, parseSettingsRoute, useLocation } from "../lib/route.ts";
import { leaveSafely } from "../lib/unsaved.tsx";
import { agent, skillResponse, skillSummary, trigger } from "../test/fixtures.ts";
import { SettingsWindow } from "./SettingsWindow.tsx";

const fetchSetup = {
  providers: ["reader"],
  providerOrder: ["reader", "tinyfish"],
  providerStatus: [{ id: "reader", configured: true }],
};
const searchSetup = { providers: ["exa"], providerOrder: ["exa"], providerStatus: [], searxngUrl: "", codexModel: "m" };

function App({ api, onClose }: { api: Record<string, unknown>; onClose: () => void }) {
  const settings = parseSettingsRoute(useLocation());
  return settings ? (
    <SettingsWindow
      api={api as never}
      agents={[agent()]}
      companion={null}
      sessions={[]}
      route={settings}
      wide
      memoryRev={0 as never}
      pageRev={{ triggers: 0, skills: 0 } as never}
      onClose={onClose}
      onLogout={() => {}}
    />
  ) : (
    <p>The chat</p>
  );
}

function open(route: string, over: Record<string, unknown> = {}) {
  navigate(route);
  const onClose = vi.fn();
  const api = {
    getProviders: vi.fn().mockResolvedValue({ connections: [] }),
    getEmbeddingSetup: vi.fn().mockResolvedValue(null),
    getSearchSetup: vi.fn().mockResolvedValue(searchSetup),
    getFetchSetup: vi.fn().mockResolvedValue(fetchSetup),
    getCodexImages: vi.fn().mockResolvedValue({ connected: false }),
    getImageSettings: vi.fn().mockResolvedValue({ imageModel: null, editModel: null, defaults: {}, models: [] }),
    getVoiceSettings: vi.fn().mockResolvedValue({
      voiceModel: null,
      mode: "smart",
      language: "",
      vocabulary: [],
      autoSend: false,
      models: [],
    }),
    getSkills: vi.fn().mockResolvedValue({ skills: [] }),
    getSkill: vi.fn().mockResolvedValue(skillResponse()),
    importSkill: vi.fn().mockResolvedValue({ skill: skillSummary() }),
    getPlugins: vi.fn().mockResolvedValue({ plugins: [] }),
    getTriggers: vi.fn().mockResolvedValue({ triggers: [] }),
    getEventSources: vi.fn().mockResolvedValue({ sources: [] }),
    getTrigger: vi.fn().mockResolvedValue({ trigger: trigger(), runs: [], next: null }),
    listSpaces: vi.fn().mockResolvedValue({ spaces: [] }),
    listGrants: vi.fn().mockResolvedValue({ grants: [] }),
    getGrants: vi.fn().mockResolvedValue({ grants: [] }),
    getSandboxNetwork: vi.fn().mockResolvedValue({ whitelist: ["pypi.org"], defaults: ["pypi.org"] }),
    getUsageCallers: vi.fn().mockResolvedValue({ callers: [] }),
    ...over,
  };
  render(<App api={api} onClose={onClose} />);
  return { api, onClose };
}
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const tab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0, ctrlKey: false });
const asked = () => screen.findByText("Discard unsaved changes?");

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("unsaved edits in Settings", () => {
  it.each<[string, string, () => Promise<void> | void]>([
    [
      "a new trigger",
      "/settings/triggers",
      async () => {
        await click("New trigger");
        type("Prompt", "Read the news");
      },
    ],
    [
      "a trigger's prompt",
      "/settings/triggers/trg1",
      async () => {
        await screen.findByRole("form", { name: "Settings" });
        type("Name", "Another name");
      },
    ],
    [
      "a new skill",
      "/settings/skills",
      async () => {
        await click("New skill");
        type("Instructions", "Do it well");
      },
    ],
    [
      "a skill's text",
      "/settings/skills/skl1",
      async () => {
        await click("Edit");
        type("SKILL.md", "Something else");
      },
    ],
    [
      "a new plugin",
      "/settings/plugins/new",
      async () => {
        await screen.findByRole("heading", { name: "New plugin" });
        type("Description", "Mine");
      },
    ],
    [
      "a chat provider",
      "/settings/providers",
      async () => {
        await screen.findByText("No providers connected yet.");
        type("Provider", "openai-compatible");
        type("Base URL", "https://llm.example/v1");
      },
    ],
    [
      "a decision provider",
      "/settings/providers/decision",
      async () => {
        await screen.findByText("No decision providers connected.");
        type("Name", "Judge");
      },
    ],
    [
      "a transcription provider",
      "/settings/providers/transcription",
      async () => {
        await screen.findByText("No transcription providers connected.");
        type("Name", "Speech");
      },
    ],
    [
      "embeddings",
      "/settings/providers/embedding",
      async () => {
        await waitFor(() =>
          expect((screen.getByLabelText("Embedding provider") as HTMLSelectElement).matches(":disabled")).toBe(false),
        );
        type("Embedding provider", "omlx");
      },
    ],
    [
      "web search",
      "/settings/providers/search",
      async () => {
        fireEvent.click((await screen.findAllByRole("switch"))[0]!);
      },
    ],
    [
      "web fetch",
      "/settings/providers/fetch",
      async () => {
        fireEvent.click((await screen.findAllByRole("switch"))[0]!);
      },
    ],
    [
      "images",
      "/settings/providers/images",
      async () => {
        await screen.findByRole("form", { name: "Image settings" });
        type("Format", "webp");
      },
    ],
  ])("asks before closing over %s, and only once something was typed", async (_what, route, edit) => {
    const { onClose } = open(route);
    // Everything loaded and nothing typed: no question.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onNavigationGuard()).toBe(false);
    await edit();
    await click("Close settings");
    expect(await asked()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await click("Discard");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("asks before a provider tab, the back arrow or a clicked notification takes the form away", async () => {
    open("/settings/providers");
    await screen.findByText("No providers connected yet.");
    type("Provider", "openai-compatible");
    type("Base URL", "https://llm.example/v1");
    tab("Decision");
    expect(await asked()).toBeTruthy();
    await click("Keep editing");
    expect(currentRoute()).toBe("/settings/providers");
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("https://llm.example/v1");

    leaveSafely(() => navigate("/s/ses_1"));
    expect(await asked()).toBeTruthy();
    expect(currentRoute()).toBe("/settings/providers");
    await click("Discard");
    expect(await screen.findByText("The chat")).toBeTruthy();
    expect(currentRoute()).toBe("/s/ses_1");
  });

  it("asks before the back arrow leaves a trigger", async () => {
    open("/settings/triggers/trg1");
    await screen.findByRole("form", { name: "Settings" });
    type("Name", "Another name");
    await click("Back to Triggers");
    expect(await asked()).toBeTruthy();
    expect(currentRoute()).toBe("/settings/triggers/trg1");
    await click("Discard");
    await waitFor(() => expect(currentRoute()).toBe("/settings/triggers"));
  });

  it("opens the page of what was saved, and Back goes to the list, not to a leftover entry", async () => {
    open("/settings/skills");
    await click("New skill");
    type("Name", "weekly-review");
    type("Description", "A review");
    type("Instructions", "Do it well");
    await waitFor(() => expect(onNavigationGuard()).toBe(true));
    await click("Create skill");
    await waitFor(() => expect(currentRoute()).toBe("/settings/skills/skl1"));
    await screen.findByRole("heading", { name: "Versions" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(currentRoute()).toBe("/settings/skills/skl1");
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    window.history.back();
    await waitFor(() => expect(currentRoute()).toBe("/settings/skills"));
    expect(onNavigationGuard()).toBe(false);
  });

  it("keeps an unsaved whitelist while another Permissions tab is open", async () => {
    open("/settings/permissions");
    tab("Sandbox");
    fireEvent.change(await screen.findByLabelText("Add a site or network"), { target: { value: "wiki.lan" } });
    await click("Add");
    tab("New chats");
    tab("Sandbox");
    expect(await screen.findByText("wiki.lan")).toBeTruthy();
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
  });
});
