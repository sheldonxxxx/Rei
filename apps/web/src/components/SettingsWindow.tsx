import type { Agent, Companion, Session } from "@rei/protocol";
import type { MouseEvent } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Field, FieldContent, FieldDescription, FieldTitle } from "@/components/primitives/field.tsx";
import { Switch } from "@/components/primitives/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/primitives/tabs.tsx";
import { ToggleGroup, ToggleGroupItem } from "@/components/primitives/toggle-group.tsx";
import type { Api } from "../api/client.ts";
import { useFullMode } from "../lib/fullMode.tsx";
import type { SettingsRoute, SettingsSection } from "../lib/route.ts";
import {
  currentRoute,
  type GeneralTab,
  isCapabilityView,
  isGeneralTab,
  NAVIGATION_GUARD,
  navigate,
  onNavigationGuard,
  SETTINGS_PATH,
  SETTINGS_SECTIONS,
  settingsHref,
  TRIGGERS_PATH,
} from "../lib/route.ts";
import { MODES, parseMode, useTheme } from "../lib/theme.tsx";
import { UnsavedChangesProvider, useAnyUnsaved, useAskBeforeLeaving } from "../lib/unsaved.tsx";
import type { MemoryRev, PageRev } from "../stream/hooks.ts";
import { AccountSecurity } from "./AccountSecurity.tsx";
import { BackButton } from "./BackButton.tsx";
import { BackupSettingsPage } from "./BackupSettingsPage.tsx";
import { CapabilitiesPage } from "./CapabilitiesPage.tsx";
import { CompanionSetting } from "./CompanionSetting.tsx";
import { DevicesSettings } from "./DevicesSettings.tsx";
import { DiscardDialog } from "./DiscardDialog.tsx";
import type { IconName } from "./Icon.tsx";
import { Icon } from "./Icon.tsx";
import { KnowledgeMcpPage } from "./KnowledgeMcpPage.tsx";
import { MemoryPage } from "./MemoryPage.tsx";
import { Modal } from "./Modal.tsx";
import { ModelSettingsPage } from "./ModelSettingsPage.tsx";
import { NotificationSettings } from "./NotificationSettings.tsx";
import { PageShell } from "./PageShell.tsx";
import { PasskeySettings } from "./PasskeySettings.tsx";
import { PermissionsPage } from "./PermissionsPage.tsx";
import { ProviderSettingsPage } from "./ProviderSettingsPage.tsx";
import { RuntimeSettingsPage } from "./RuntimeSettingsPage.tsx";
import { StorageSettingsPage } from "./StorageSettingsPage.tsx";
import { TimeZoneSetting } from "./TimeZoneSetting.tsx";
import { TitleSettings } from "./TitleSettings.tsx";
import { TriggersPage } from "./TriggersPage.tsx";
import { UsagePage } from "./UsagePage.tsx";

const SECTIONS: Record<SettingsSection, { label: string; icon: IconName }> = {
  general: { label: "General", icon: "sliders" },
  notifications: { label: "Notifications", icon: "bell" },
  usage: { label: "Usage", icon: "usage" },
  memory: { label: "Memory", icon: "memory" },
  triggers: { label: "Triggers", icon: "clock" },
  plugins: { label: "Capabilities", icon: "puzzle" },
  skills: { label: "Skills", icon: "sparkle" },
  connectors: { label: "Connectors", icon: "globe" },
  providers: { label: "Providers", icon: "key" },
  models: { label: "Models", icon: "brain" },
  runtime: { label: "Runtime", icon: "sparkle" },
  permissions: { label: "Permissions", icon: "shield" },
  mcp: { label: "MCP", icon: "plug" },
  backups: { label: "Backups", icon: "archive" },
  storage: { label: "Storage", icon: "disk" },
};

interface Props {
  api: Api;
  agents: Agent[];
  companion: Companion | null;
  sessions: Session[];
  route: SettingsRoute;
  /** Wide screens get a centred window with the sections beside the content; a phone gets a full-screen sheet. */
  wide: boolean;
  memoryRev: MemoryRev;
  pageRev: PageRev;
  onClose: () => void;
  onLogout: () => void;
}

/** Settings: General, Memory, Triggers, Capabilities (plugins, skills, connectors) and Permissions in one window over the chat. Close it and you are back in the chat. */
export function SettingsWindow(props: Props) {
  return (
    <UnsavedChangesProvider>
      <SettingsWindowBody {...props} />
    </UnsavedChangesProvider>
  );
}

/**
 * Where a leave was asked for while a form has unsaved edits: closing the window, following a link to another section,
 * the browser's Back, or something else that takes the form away (its own back button, a tab, a clicked notification).
 */
type Leaving =
  { kind: "close" } | { kind: "section"; href: string } | { kind: "back" } | { kind: "run"; run: () => void };

/** A history move the window started itself, so its popstate is not read as the user's back button. */
type Pending =
  | { kind: "drop" }
  | { kind: "back" }
  | { kind: "close" }
  | { kind: "href"; href: string }
  | { kind: "run"; run: () => void };

/** The sections whose route id opens a detail view with its own Back; elsewhere it only picks a tab. */
const hasDetail = (section: SettingsSection) => section === "triggers" || isCapabilityView(section);

function SettingsWindowBody({
  api,
  agents,
  companion,
  sessions,
  route,
  wide,
  memoryRev,
  pageRev,
  onClose,
  onLogout,
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const dirty = useAnyUnsaved();
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const requestClose = () => (dirty ? setLeaving({ kind: "close" }) : onClose());
  useAskBeforeLeaving(dirty, (run) => setLeaving({ kind: "run", run }));
  // A link to another section (the nav, or Back) asks first while a form is dirty.
  const guardLinks = (event: MouseEvent<HTMLElement>) => {
    if (!dirty || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = (event.target as Element).closest?.("a[href^='/']");
    if (!(link instanceof HTMLAnchorElement)) return;
    const href = link.getAttribute("href") ?? "";
    if (href === currentRoute()) return;
    event.preventDefault();
    event.stopPropagation();
    setLeaving({ kind: "section", href });
  };

  // The browser's back button. While a form is dirty there is one extra history entry on top of the page, the guard.
  // Back pops the guard; the page puts it back and asks. Leaving then steps back past the guard (and the page) itself.
  const dirtyRef = useRef(dirty);
  const onCloseRef = useRef(onClose);
  const guardOnTop = useRef(false);
  const pending = useRef<Pending | null>(null);
  const backTimer = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
    onCloseRef.current = onClose;
  });
  useEffect(() => {
    if (dirty && !guardOnTop.current) {
      window.history.pushState({ [NAVIGATION_GUARD]: true }, "", window.location.href);
      guardOnTop.current = true;
    } else if (!dirty && guardOnTop.current && !pending.current) {
      // Saved: drop the guard quietly so Back goes where it would have gone anyway.
      guardOnTop.current = false;
      // A save that opened another page put that page in the guard's place (see `navigate`): nothing to drop then.
      if (!onNavigationGuard()) return;
      pending.current = { kind: "drop" };
      window.history.back();
    }
  }, [dirty]);
  useEffect(() => {
    const onPop = () => {
      const next = pending.current;
      if (next) {
        pending.current = null;
        window.clearTimeout(backTimer.current);
        if (next.kind === "href") navigate(next.href);
        else if (next.kind === "close") onCloseRef.current();
        else if (next.kind === "run") next.run();
        return;
      }
      if (!guardOnTop.current) return;
      guardOnTop.current = false;
      if (!dirtyRef.current) return;
      window.history.pushState({ [NAVIGATION_GUARD]: true }, "", window.location.href);
      guardOnTop.current = true;
      setLeaving({ kind: "back" });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const leave = () => {
    const target = leaving;
    setLeaving(null);
    if (!target) return;
    if (!guardOnTop.current) {
      // No guard entry on top (it was never placed or already dropped): leave directly.
      if (target.kind === "close") onCloseRef.current();
      else if (target.kind === "section") navigate(target.href);
      else if (target.kind === "run") target.run();
      else window.history.back();
      return;
    }
    guardOnTop.current = false;
    if (target.kind === "back") {
      // Past the guard and the settings page, to where Settings was opened from.
      pending.current = { kind: "back" };
      window.history.go(-2);
      // With nothing earlier in the history, go(-2) does nothing; close the window instead.
      backTimer.current = window.setTimeout(() => {
        if (pending.current?.kind !== "back") return;
        pending.current = null;
        onCloseRef.current();
      }, 300);
    } else {
      pending.current = target.kind === "section" ? { kind: "href", href: target.href } : target;
      window.history.go(-1);
    }
  };
  // "/settings" alone: General beside the sections on a wide screen, the list of sections on a phone.
  const section = route.section ?? (wide ? "general" : null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset scroll on section or detail navigation, even though neither value is read by the effect.
  useLayoutEffect(() => {
    const body = root.current?.querySelector<HTMLElement>(".settings-body");
    if (body) body.scrollTop = 0;
  }, [section, route.id]);

  const focusContents = (event: Event) => {
    event.preventDefault();
    const el = root.current;
    (
      el?.querySelector<HTMLElement>('.settings-nav [aria-current="page"], .settings-head .back, .settings-list a') ??
      el?.querySelector<HTMLElement>(".settings-close")
    )?.focus();
  };
  const navLink =
    "row flex min-h-10 w-full items-center gap-2.5 rounded-2xl px-3 text-sm text-foreground no-underline outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/30 aria-[current=page]:bg-accent aria-[current=page]:font-medium";
  const content =
    section === "general" ? (
      <GeneralSettings
        api={api}
        agents={agents}
        companion={companion}
        tab={isGeneralTab(route.id) ? route.id : null}
        onLogout={onLogout}
      />
    ) : section === "notifications" ? (
      <NotificationsPage api={api} />
    ) : section === "usage" ? (
      <UsagePage api={api} tab={route.id} />
    ) : section === "memory" ? (
      <MemoryPage api={api} agents={agents} rev={memoryRev} />
    ) : section === "triggers" ? (
      <TriggersPage
        api={api}
        agents={agents}
        id={route.id}
        rev={pageRev.triggers}
        onClosed={() => navigate(TRIGGERS_PATH)}
      />
    ) : isCapabilityView(section) ? (
      <CapabilitiesPage api={api} agents={agents} view={section} id={route.id} rev={pageRev.skills} />
    ) : section === "providers" ? (
      <ProviderSettingsPage api={api} tab={route.id} />
    ) : section === "models" ? (
      <ModelSettingsPage api={api} />
    ) : section === "runtime" ? (
      <RuntimeSettingsPage api={api} />
    ) : section === "permissions" ? (
      <PermissionsPage api={api} agents={agents} sessions={sessions} />
    ) : section === "mcp" ? (
      <KnowledgeMcpPage api={api} />
    ) : section === "backups" ? (
      <BackupSettingsPage api={api} />
    ) : section === "storage" ? (
      <StorageSettingsPage api={api} />
    ) : null;

  const onEscapeKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value !== "") {
      event.preventDefault();
    }
  };

  const navList = (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {SETTINGS_SECTIONS.map((s) => (
        <li key={s}>
          <a
            href={settingsHref(s)}
            className={navLink}
            aria-current={section === s || (s === "plugins" && isCapabilityView(section)) ? "page" : undefined}
          >
            <Icon name={SECTIONS[s].icon} size="lg" />
            <span className="row-title truncate">{SECTIONS[s].label}</span>
          </a>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <Modal
        wide={wide}
        title="Settings"
        nav={wide ? navList : undefined}
        navLabel="Settings sections"
        mobileBack={
          section && !(route.id && hasDetail(section)) ? (
            <BackButton label="Back to Settings" href={SETTINGS_PATH} className="back" />
          ) : undefined
        }
        closeLabel="Close settings"
        closeClassName="settings-close"
        contentRef={root}
        onClose={requestClose}
        onOpenAutoFocus={focusContents}
        onEscapeKeyDown={onEscapeKeyDown}
        onClickCapture={guardLinks}
        className="settings"
      >
        {section ? (
          content
        ) : (
          <nav aria-label="Settings sections">
            <ul className="settings-list m-0 flex list-none flex-col gap-1 p-0">
              {SETTINGS_SECTIONS.map((s) => (
                <li key={s}>
                  <a href={settingsHref(s)} className={` ${navLink} min-h-13 text-base`}>
                    <Icon name={SECTIONS[s].icon} size="lg" />
                    <span className="row-title flex-1">{SECTIONS[s].label}</span>
                    <Icon name="forward" />
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </Modal>
      <DiscardDialog open={leaving !== null} onKeep={() => setLeaving(null)} onDiscard={leave} />
    </>
  );
}

/** Mode (Auto, Light, Dark), kept on this device. It applies at once. */
function AppearanceSettings() {
  const { mode, setMode } = useTheme();
  const modeId = useId();
  return (
    <Field className="setting-row min-w-0 justify-between gap-5 py-5 [&+[data-slot=field]]:border-t setting-stack items-stretch py-5">
      <div className="setting-text min-w-0">
        <span id={`${modeId}-label`} className="setting-label text-sm font-medium">
          Mode
        </span>
        <FieldDescription>Auto follows your device</FieldDescription>
      </div>
      <ToggleGroup
        type="single"
        variant="outline"
        spacing={0}
        value={mode}
        onValueChange={(v) => v && setMode(parseMode(v))}
        aria-labelledby={`${modeId}-label`}
      >
        {/* No Tip around Auto: Tooltip's trigger overwrites the toggle's data-state, so the pressed style never shows. */}
        {MODES.map((m) => (
          <ToggleGroupItem key={m.id} value={m.id} className="min-w-20">
            {m.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </Field>
  );
}

/** Appearance, then Full mode: it shows each step, Inspect and Fork from a step. Kept on this device. */
function GeneralSettings({
  api,
  agents,
  companion,
  tab: requestedTab = null,
  onLogout,
}: {
  api: Api;
  agents: Agent[];
  companion: Companion | null;
  tab?: GeneralTab | null;
  onLogout: () => void;
}) {
  const { full, setFull } = useFullMode();
  const labelId = useId();
  const helpId = useId();
  const [tab, setTab] = useState<GeneralTab>(requestedTab ?? "appearance");
  useEffect(() => {
    setTab(requestedTab ?? "appearance");
  }, [requestedTab]);
  return (
    <PageShell title="General">
      <Tabs value={tab} onValueChange={(value) => setTab(value as typeof tab)} className="min-w-0 gap-5">
        <TabsList
          aria-label="General settings"
          className="max-w-full flex-wrap justify-start group-data-horizontal/tabs:h-auto"
        >
          <TabsTrigger value="appearance">Appearance</TabsTrigger>
          <TabsTrigger value="assistant">Assistant</TabsTrigger>
          <TabsTrigger value="account">Account</TabsTrigger>
        </TabsList>
        <TabsContent value="appearance" className="flex min-w-0 flex-col">
          <AppearanceSettings />
          <Field
            orientation="horizontal"
            className="setting-row min-w-0 items-center justify-between gap-5 border-t py-5"
          >
            <FieldContent className="setting-text min-w-0">
              <FieldTitle id={labelId} className="setting-label text-sm font-medium">
                Show details
              </FieldTitle>
              <FieldDescription id={helpId}>Steps, Inspect and Fork</FieldDescription>
            </FieldContent>
            <Switch checked={full} aria-labelledby={labelId} aria-describedby={helpId} onCheckedChange={setFull} />
          </Field>
        </TabsContent>
        <TabsContent value="assistant" className="flex min-w-0 flex-col">
          <CompanionSetting api={api} agents={agents} companion={companion} />
          <TimeZoneSetting api={api} />
          <TitleSettings api={api} />
        </TabsContent>
        <TabsContent value="account" className="flex min-w-0 flex-col">
          <PasskeySettings api={api} />
          <AccountSecurity api={api} />
          <DevicesSettings api={api} onLogout={onLogout} />
          <div className="flex border-t py-5">
            <Button type="button" variant="outline" className="w-fit" onClick={onLogout}>
              <Icon name="logout" />
              Log out
            </Button>
          </div>
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}

function NotificationsPage({ api }: { api: Api }) {
  return (
    <PageShell title="Notifications">
      <NotificationSettings api={api} />
    </PageShell>
  );
}
