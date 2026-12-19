import type { Agent } from "@rei/protocol";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/primitives/tabs.tsx";
import type { Api } from "../api/client.ts";
import { CAPABILITY_VIEWS, type CapabilityView, settingsHref } from "../lib/route.ts";
import { ConnectorsPage } from "./ConnectorsPage.tsx";
import { PluginsPage } from "./PluginsPage.tsx";
import { SkillsPage } from "./SkillsPage.tsx";

const LABEL: Record<CapabilityView, string> = { plugins: "Plugins", skills: "Skills", connectors: "Connectors" };

interface Props {
  api: Api;
  agents: Agent[];
  view: CapabilityView;
  /** The open plugin, skill or connector; null shows the view's list. */
  id: string | null;
  /** From the global stream: rises when a skill or plugin changed. */
  rev: number;
}

/**
 * Settings → Capabilities: what the assistants can use, in three views. Plugins are optional packages; Skills and
 * Connectors list everything, standalone or from a plugin, with its owner. Skills also show which agents may use each.
 */
export function CapabilitiesPage({ api, agents, view, id, rev }: Props) {
  const body =
    view === "plugins" ? (
      <PluginsPage api={api} agents={agents} id={id} rev={rev} />
    ) : view === "skills" ? (
      <SkillsPage api={api} agents={agents} id={id} rev={rev} />
    ) : (
      <ConnectorsPage api={api} agents={agents} id={id} />
    );
  if (id) return body;
  return (
    <Tabs value={view} className="min-w-0 gap-5">
      <TabsList aria-label="Capabilities" className="max-w-full group-data-horizontal/tabs:h-auto">
        {CAPABILITY_VIEWS.map((v) => (
          <TabsTrigger key={v} value={v} asChild>
            <a href={settingsHref(v)}>{LABEL[v]}</a>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={view} className="flex min-w-0 flex-col gap-5">
        {body}
      </TabsContent>
    </Tabs>
  );
}
