import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/primitives/tabs.tsx";
import type { Api } from "../api/client.ts";
import { navigate, settingsHref } from "../lib/route.ts";
import { leaveSafely } from "../lib/unsaved.tsx";
import { DecisionProviderSettings } from "./DecisionProviderSettings.tsx";
import { EmbeddingSettings } from "./EmbeddingSettings.tsx";
import { FetchProviderSettings } from "./FetchProviderSettings.tsx";
import { ImagesSettings } from "./ImagesSettings.tsx";
import { PageShell } from "./PageShell.tsx";
import { ProvidersPage } from "./ProvidersPage.tsx";
import { SetupServices } from "./SetupServices.tsx";
import { TranscriptionProviderSettings } from "./TranscriptionProviderSettings.tsx";
import { VoiceSettingsSection } from "./VoiceSettingsSection.tsx";

export function ProviderSettingsPage({ api, tab }: { api: Api; tab: string | null }) {
  const selected =
    tab === "decision" ||
    tab === "transcription" ||
    tab === "embedding" ||
    tab === "search" ||
    tab === "fetch" ||
    tab === "images"
      ? tab
      : "chat";
  // "?edit=<id>" (from the Images tab) opens that chat provider's editor.
  const editId = selected === "chat" ? new URLSearchParams(window.location.search).get("edit") : null;
  return (
    <PageShell title="Providers">
      <Tabs
        value={selected}
        // Focus alone must not switch: it comes back to the pressed tab after "Keep editing" and would ask again.
        activationMode="manual"
        onValueChange={(value) => {
          leaveSafely(() => navigate(settingsHref("providers", value === "chat" ? null : value)));
        }}
        className="min-w-0 gap-5"
      >
        <TabsList
          aria-label="Provider types"
          className="max-w-full flex-wrap justify-start group-data-horizontal/tabs:h-auto"
        >
          <TabsTrigger value="chat">Chat</TabsTrigger>
          <TabsTrigger value="decision">Decision</TabsTrigger>
          <TabsTrigger value="transcription">Transcription</TabsTrigger>
          <TabsTrigger value="embedding">Embeddings</TabsTrigger>
          <TabsTrigger value="search">Web search</TabsTrigger>
          <TabsTrigger value="fetch">Web fetch</TabsTrigger>
          <TabsTrigger value="images">Images</TabsTrigger>
        </TabsList>
        <TabsContent value="chat">
          <ProvidersPage
            api={api}
            embedded
            editId={editId}
            description="Connect a provider, then choose models in Settings → Models."
          />
        </TabsContent>
        <TabsContent value="decision">
          <DecisionProviderSettings api={api} />
        </TabsContent>
        <TabsContent value="transcription">
          <TranscriptionProviderSettings api={api} />
          <VoiceSettingsSection api={api} />
        </TabsContent>
        <TabsContent value="embedding">
          <EmbeddingSettings api={api} onSaved={() => {}} />
        </TabsContent>
        <TabsContent value="search">
          <SetupServices api={api} kind="search" onSaved={() => {}} />
        </TabsContent>
        <TabsContent value="fetch">
          <FetchProviderSettings api={api} />
        </TabsContent>
        <TabsContent value="images">
          <ImagesSettings api={api} />
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
