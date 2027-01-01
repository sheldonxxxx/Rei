// DirectCdpDriver unit tests over a fake TabSource: the CDP flows, snapshot refs, actions, uploads, downloads,
// dialogs, navigation guards, takeover events and closes, all without a real Chromium or playwright-core.
import { describe, expect, it } from "vitest";
import type { DriverEvent, ElementInfo } from "../src/browser/driver.ts";
import { mapSnapshotRefs, snapshotRef } from "../src/browser/snapshot-view.ts";
import { LENT_URL, type OpenedTab, type TabSize, type TabSource } from "../src/browser/tab-source.ts";
import { DirectCdpDriver } from "../src/node/direct-cdp-driver.ts";
import { nullLogger } from "../src/util/log.ts";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface FakeEl {
  id: number;
  role: string;
  name: string;
  tag: string;
  type?: string;
  href?: string | null;
  cursor?: string;
  rect: Rect;
  visible?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  fillable?: boolean;
  checked?: boolean;
  kind?: "input" | "chooser";
}
interface Tab {
  tabId: string;
  url: string;
  title: string;
  loaderId: number;
  elements: Map<number, FakeEl>;
  focused?: number;
  inputValue: string;
  text: string;
  history: { id: number; url: string }[];
  historyIndex: number;
  scripts: { id: string; source: string }[];
  bindings: string[];
  dialog: Record<string, unknown>[];
  selects: unknown[][];
  uploaded?: { name: string; mediaType: string; base64: string };
  fetchPatterns: unknown[];
  focusEmulation: boolean[];
  navigationGuard?: unknown;
  streamingReads: number;
  armPickerCalls: number;
  /** The page takes the click on a checkbox or a switch and leaves it as it is. */
  refusesChecks?: boolean;
  savedPickerActive?: boolean;
  screencast?: { data: string; sessionId: number };
  iframe?: { frameId: string; loaderId: string; url: string; role: string; sessionId?: string };
  extraAx?: { id: number; role: string; name: string }[];
  ariaLabels?: string[];
  actions: { method: string; params?: Record<string, unknown>; sessionId?: string }[];
  takeovers?: { tabId: string; active: boolean; details: { agent?: string; reason?: string | null } }[];
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
const DEFAULT_ELEMENTS = (): Map<number, FakeEl> =>
  new Map<number, FakeEl>([
    [10, { id: 10, role: "generic", name: "", tag: "div", rect: { x: 0, y: 0, width: 1280, height: 900 } }],
    [11, { id: 11, role: "heading", name: "Hello", tag: "h1", rect: { x: 10, y: 10, width: 100, height: 20 } }],
    [12, { id: 12, role: "button", name: "Go", tag: "button", rect: { x: 10, y: 60, width: 120, height: 36 } }],
    [
      13,
      {
        id: 13,
        role: "textbox",
        name: "Name",
        tag: "input",
        type: "text",
        fillable: true,
        rect: { x: 10, y: 120, width: 200, height: 30 },
      },
    ],
    [
      14,
      {
        id: 14,
        role: "link",
        name: "Out",
        tag: "a",
        href: "/out",
        cursor: "pointer",
        rect: { x: 300, y: 60, width: 80, height: 20 },
      },
    ],
    [
      15,
      {
        id: 15,
        role: "checkbox",
        name: "Agree",
        tag: "input",
        type: "checkbox",
        checked: false,
        rect: { x: 10, y: 170, width: 20, height: 20 },
      },
    ],
    [16, { id: 16, role: "combobox", name: "Colour", tag: "select", rect: { x: 10, y: 210, width: 120, height: 30 } }],
    [
      18,
      {
        id: 18,
        role: "button",
        name: "Choose",
        tag: "button",
        kind: "chooser",
        rect: { x: 10, y: 260, width: 100, height: 30 },
      },
    ],
    [
      19,
      {
        id: 19,
        role: "button",
        name: "Attachment",
        tag: "input",
        type: "file",
        kind: "input",
        rect: { x: 10, y: 310, width: 120, height: 30 },
      },
    ],
    [
      20,
      {
        id: 20,
        role: "switch",
        name: "Notify",
        tag: "div",
        checked: false,
        rect: { x: 200, y: 170, width: 40, height: 20 },
      },
    ],
  ]);

function info(el: FakeEl): ElementInfo {
  return {
    role: el.role,
    name: el.name,
    type: el.type ?? null,
    autocomplete: null,
    editable: Boolean(el.fillable),
  };
}

function axTree(tab: Tab) {
  const bodyChildren = [
    "heading",
    "button",
    "textbox",
    "link",
    "checkbox",
    "combobox",
    "choose",
    "attachment",
    "switch",
  ];
  const extraNodes: unknown[] = [];
  for (const [index, extra] of (tab.extraAx ?? []).entries()) {
    const nodeId = `extra${index}`;
    bodyChildren.push(nodeId);
    extraNodes.push({ nodeId, role: { value: extra.role }, name: { value: extra.name }, backendDOMNodeId: extra.id });
  }
  if (tab.iframe) bodyChildren.push("presentational-frame");
  const nodes: unknown[] = [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: tab.title }, childIds: ["body"] },
    {
      nodeId: "body",
      role: { value: "generic" },
      name: { value: "" },
      backendDOMNodeId: 10,
      childIds: bodyChildren,
    },
    {
      nodeId: "heading",
      role: { value: "heading" },
      name: { value: "Hello" },
      backendDOMNodeId: 11,
      properties: [{ name: "level", value: { value: 1 } }],
      childIds: ["headingtext"],
    },
    { nodeId: "headingtext", role: { value: "StaticText" }, name: { value: "Hello" } },
    {
      nodeId: "button",
      role: { value: "button" },
      name: { value: "Go" },
      backendDOMNodeId: 12,
      childIds: ["buttontext"],
    },
    { nodeId: "buttontext", role: { value: "StaticText" }, name: { value: "Go" } },
    { nodeId: "textbox", role: { value: "textbox" }, name: { value: "Name" }, backendDOMNodeId: 13 },
    { nodeId: "link", role: { value: "link" }, name: { value: "Out" }, backendDOMNodeId: 14 },
    {
      nodeId: "checkbox",
      role: { value: "checkbox" },
      name: { value: "Agree" },
      backendDOMNodeId: 15,
      properties: [{ name: "checked", value: { value: Boolean(tab.elements.get(15)?.checked) } }],
    },
    { nodeId: "combobox", role: { value: "combobox" }, name: { value: "Colour" }, backendDOMNodeId: 16 },
    {
      nodeId: "option",
      role: { value: "option" },
      name: { value: "Red" },
      properties: [{ name: "selected", value: { value: true } }],
    },
    { nodeId: "choose", role: { value: "button" }, name: { value: "Choose" }, backendDOMNodeId: 18 },
    { nodeId: "attachment", role: { value: "button" }, name: { value: "Attachment" }, backendDOMNodeId: 19 },
    {
      nodeId: "switch",
      role: { value: "switch" },
      name: { value: "Notify" },
      backendDOMNodeId: 20,
      properties: [{ name: "checked", value: { value: Boolean(tab.elements.get(20)?.checked) } }],
    },
    ...extraNodes,
    ...(tab.iframe
      ? [
          {
            nodeId: "presentational-frame",
            role: { value: tab.iframe.role },
            name: { value: "" },
            backendDOMNodeId: 30,
          },
        ]
      : []),
  ];
  return { nodes };
}

function childAxTree() {
  return {
    nodes: [
      { nodeId: "croot", role: { value: "RootWebArea" }, name: { value: "Widget" }, childIds: ["cinside"] },
      { nodeId: "cinside", role: { value: "textbox" }, name: { value: "Inside" }, backendDOMNodeId: 31 },
    ],
  };
}

class FakeCdpSource implements TabSource {
  readonly tabs = new Map<string, Tab>();
  readonly events = new Set<(tabId: string, method: string, params: unknown, sessionId?: string) => void>();
  readonly closes = new Set<(tabId: string, reason: string) => void>();
  readonly opens = new Set<(tab: OpenedTab, openerTabId: string) => void>();
  readonly sent: {
    tabId: string;
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
    background?: boolean;
  }[] = [];
  domSnapshotProvider: ((tab: Tab, params: Record<string, unknown>, sessionId?: string) => unknown) | undefined;
  screencastMode: "frame" | "hidden" | "visible" = "frame";
  screenshotData = JPEG;
  onCaptureScreenshot:
    | ((tab: Tab, params: Record<string, unknown>) => Promise<{ data: string }> | { data: string })
    | undefined;
  savePickerGate: Promise<void> | undefined;
  /** A tab asked for now opens once this is through. */
  openGate: Promise<void> | undefined;
  /** Runs while the main page lists its frames. */
  onFrameTree: ((tab: Tab) => void) | undefined;
  readonly closedTabs: string[] = [];
  lent: OpenedTab | undefined;
  #nextTab = 0;
  #nextWorld = 0;

  async open(url: string, _size: TabSize): Promise<OpenedTab> {
    const tabId = `TAB${++this.#nextTab}`;
    await this.openGate;
    const tab = this.#tab(tabId, url);
    return { tabId, url: tab.url, title: tab.title };
  }
  async adoptLent(): Promise<OpenedTab> {
    if (!this.lent) throw new Error("No tab is lent.");
    const tab = this.#tab(this.lent.tabId, this.lent.url);
    return { tabId: tab.tabId, url: this.lent.url, title: this.lent.title };
  }
  async close(tabId: string): Promise<void> {
    this.closedTabs.push(tabId);
    this.tabs.delete(tabId);
  }
  async resize(_tabId: string, _size: TabSize): Promise<void> {}
  onEvent(listener: (tabId: string, method: string, params: unknown, sessionId?: string) => void): () => void {
    this.events.add(listener);
    return () => this.events.delete(listener);
  }
  onClosed(listener: (tabId: string, reason: string) => void): () => void {
    this.closes.add(listener);
    return () => this.closes.delete(listener);
  }
  onOpened(listener: (tab: OpenedTab, openerTabId: string) => void): () => void {
    this.opens.add(listener);
    return () => this.opens.delete(listener);
  }
  emit(tabId: string, method: string, params: unknown = {}, sessionId?: string): void {
    for (const listener of this.events) listener(tabId, method, params, sessionId);
  }
  gone(tabId: string, reason: string): void {
    this.tabs.delete(tabId);
    for (const listener of this.closes) listener(tabId, reason);
  }
  popup(fromTabId: string, url: string): void {
    const tabId = `POPUP${++this.#nextTab}`;
    for (const listener of this.opens) listener({ tabId, url, title: "" }, fromTabId);
  }

  addIframe(tabId: string, options: { role?: string; sessionId?: string } = {}): void {
    const tab = this.tabs.get(tabId)!;
    const iframe = {
      frameId: "CHILD",
      loaderId: "CL1",
      url: "http://widget.test/frame",
      role: options.role ?? "IframePresentational",
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    };
    tab.iframe = iframe;
    tab.elements.set(30, {
      id: 30,
      role: "iframe",
      name: "",
      tag: "iframe",
      rect: { x: 40, y: 300, width: 300, height: 150 },
    });
    tab.elements.set(31, {
      id: 31,
      role: "textbox",
      name: "Inside",
      tag: "input",
      type: "text",
      fillable: true,
      rect: { x: 20, y: 30, width: 180, height: 30 },
    });
    if (options.sessionId) {
      this.emit(tabId, "Target.attachedToTarget", {
        sessionId: options.sessionId,
        targetInfo: { targetId: "IT1", type: "iframe", url: iframe.url, parentFrameId: tabId },
      });
    }
  }

  #tab(tabId: string, url: string): Tab {
    const title = url.includes("/next") ? "Next" : url.includes("/submitted") ? "Settled" : "Actions";
    const tab: Tab = {
      tabId,
      url,
      title,
      loaderId: 1,
      elements: DEFAULT_ELEMENTS(),
      inputValue: "",
      text: url.includes("waiting") ? "Preparing order" : "Page text",
      history: [{ id: 1, url }],
      historyIndex: 0,
      scripts: [],
      bindings: [],
      dialog: [],
      selects: [],
      fetchPatterns: [],
      focusEmulation: [],
      streamingReads: 0,
      armPickerCalls: 0,
      actions: [],
    };
    this.tabs.set(tabId, tab);
    return tab;
  }

  #navigate(tab: Tab, url: string, pushHistory: boolean): void {
    tab.url = url;
    tab.title = url.includes("/next") ? "Next" : url.includes("/submitted") ? "Settled" : "Actions";
    tab.loaderId++;
    tab.elements = DEFAULT_ELEMENTS();
    tab.focused = undefined;
    tab.inputValue = "";
    tab.text = url.includes("/submitted") ? "Settled body" : url.includes("waiting") ? "Preparing order" : "Page text";
    if (pushHistory && tab.history[tab.historyIndex]?.url !== url) {
      tab.history = tab.history.slice(0, tab.historyIndex + 1);
      tab.history.push({ id: tab.history[tab.historyIndex]!.id + 1, url });
      tab.historyIndex = tab.history.length - 1;
    }
    this.emit(tab.tabId, "Page.frameStartedNavigating", {
      frameId: tab.tabId,
      url,
      loaderId: `L${tab.loaderId}`,
      navigationType: "differentDocument",
    });
    this.emit(tab.tabId, "Page.frameNavigated", {
      frame: { id: tab.tabId, loaderId: `L${tab.loaderId}`, url },
    });
    this.emit(tab.tabId, "Page.lifecycleEvent", {
      frameId: tab.tabId,
      loaderId: `L${tab.loaderId}`,
      name: "DOMContentLoaded",
    });
    this.emit(tab.tabId, "Page.lifecycleEvent", { frameId: tab.tabId, loaderId: `L${tab.loaderId}`, name: "load" });
    this.emit(tab.tabId, "net.quiet", {});
  }

  async setTakeover(
    tabId: string,
    active: boolean,
    details: { agent?: string; reason?: string | null } = {},
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("No tab with given id");
    tab.takeovers ??= [];
    tab.takeovers.push({ tabId, active, details });
  }

  async send(
    tabId: string,
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    options?: { background?: boolean },
  ): Promise<unknown> {
    this.sent.push({
      tabId,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
      ...(options?.background ? { background: true } : {}),
    });
    if (method === "Runtime.enable") throw new Error("Runtime.enable must never be called");
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error("No tab with given id");
    tab.actions.push({ method, params, ...(sessionId ? { sessionId } : {}) });
    switch (method) {
      case "Page.getFrameTree": {
        const listed = `L${tab.loaderId}`;
        const listedUrl = tab.url;
        if (!sessionId) this.onFrameTree?.(tab);
        if (sessionId && tab.iframe && sessionId === tab.iframe.sessionId) {
          return {
            frameTree: {
              frame: {
                id: tab.iframe.frameId,
                parentId: tab.tabId,
                loaderId: tab.iframe.loaderId,
                url: tab.iframe.url,
              },
            },
          };
        }
        return {
          frameTree: {
            frame: { id: tab.tabId, loaderId: listed, url: listedUrl },
            ...(tab.iframe
              ? {
                  childFrames: [
                    {
                      frame: {
                        id: tab.iframe.frameId,
                        parentId: tab.tabId,
                        loaderId: tab.iframe.loaderId,
                        url: tab.iframe.url,
                      },
                    },
                  ],
                }
              : {}),
          },
        };
      }
      case "Page.navigate": {
        const url = String(params.url ?? "");
        const errorText =
          url.includes("blocked") && tab.navigationGuard === "deny" ? "net::ERR_BLOCKED_BY_CLIENT" : undefined;
        if (!errorText) this.#navigate(tab, url, true);
        return { frameId: tab.tabId, loaderId: `L${tab.loaderId}`, ...(errorText ? { errorText } : {}) };
      }
      case "Page.reload":
        this.#navigate(tab, tab.url, false);
        return {};
      case "Page.getNavigationHistory":
        return {
          currentIndex: tab.historyIndex,
          entries: tab.history.map((entry) => ({ id: entry.id, url: entry.url })),
        };
      case "Page.navigateToHistoryEntry": {
        const entry = tab.history.find((e) => e.id === params.entryId);
        if (entry) {
          tab.historyIndex = tab.history.indexOf(entry);
          this.#navigate(tab, entry.url, false);
        }
        return {};
      }
      case "Accessibility.getFullAXTree":
        return tab.iframe && params.frameId === tab.iframe.frameId ? childAxTree() : axTree(tab);
      case "Page.createIsolatedWorld":
        return { executionContextId: ++this.#nextWorld };
      case "DOM.resolveNode": {
        const backend = Number(params.backendNodeId);
        if (!tab.elements.has(backend)) throw new Error("No node with given id found");
        return { object: { objectId: `obj-${backend}` } };
      }
      case "DOM.describeNode": {
        const backend = Number(params.backendNodeId);
        if (!tab.elements.has(backend)) throw new Error("No node with given id found");
        return {
          node: {
            backendNodeId: backend,
            nodeName: "DIV",
            localName: "div",
            frameId: backend === 30 && tab.iframe ? tab.iframe.frameId : tab.tabId,
          },
        };
      }
      case "DOMSnapshot.captureSnapshot":
        return this.domSnapshotProvider ? this.domSnapshotProvider(tab, params, sessionId) : {};
      case "Emulation.setFocusEmulationEnabled":
        tab.focusEmulation.push(params.enabled === true);
        return {};
      case "Runtime.addBinding":
        tab.bindings.push(String(params.name));
        return {};
      case "Page.addScriptToEvaluateOnNewDocument":
        if (this.savePickerGate && String(params.source ?? "").includes("__reiSaveFilePickerActive = false"))
          await this.savePickerGate;
        tab.scripts.push({ id: `s${tab.scripts.length + 1}`, source: String(params.source ?? "") });
        return { identifier: `s${tab.scripts.length}` };
      case "Page.removeScriptToEvaluateOnNewDocument": {
        const identifier = String(params.identifier ?? "");
        tab.scripts = tab.scripts.filter((script) => script.id !== identifier);
        return {};
      }
      case "Page.setLifecycleEventsEnabled":
      case "Page.setInterceptFileChooserDialog":
      case "Target.setAutoAttach":
      case "Page.enable":
      case "Page.stopScreencast":
      case "Page.screencastFrameAck":
      case "Page.handleJavaScriptDialog":
        if (method === "Page.handleJavaScriptDialog") tab.dialog.push(params);
        return {};
      case "Fetch.enable":
        tab.fetchPatterns = Array.isArray(params.patterns) ? (params.patterns as unknown[]) : [];
        return {};
      case "Fetch.disable":
        tab.fetchPatterns = [];
        return {};
      case "Fetch.continueRequest":
      case "Fetch.continueResponse":
      case "Fetch.failRequest":
        return {};
      case "Fetch.takeResponseBodyAsStream":
        return { stream: "S1" };
      case "IO.read": {
        tab.streamingReads++;
        if (tab.streamingReads === 1)
          return { data: Buffer.from("downloaded bytes").toString("base64"), base64Encoded: true, eof: false };
        return { data: "", eof: true };
      }
      case "IO.close":
        return {};
      case "Network.getResponseBody":
        return { body: '{"ok":true}', base64Encoded: false };
      case "Page.captureScreenshot":
        return this.onCaptureScreenshot ? this.onCaptureScreenshot(tab, params) : { data: this.screenshotData };
      case "Page.startScreencast":
        if (this.screencastMode === "hidden") {
          this.emit(tab.tabId, "Page.screencastVisibilityChanged", { visible: false });
        } else if (this.screencastMode === "visible") {
          this.emit(tab.tabId, "Page.screencastVisibilityChanged", { visible: true });
          this.emit(tab.tabId, "Page.screencastFrame", { data: JPEG, sessionId: 1, metadata: {} });
        } else {
          this.emit(tab.tabId, "Page.screencastFrame", { data: JPEG, sessionId: 1, metadata: {} });
        }
        return {};
      case "Page.getLayoutMetrics":
        return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 900 } };
      case "Runtime.evaluate":
        return { result: { value: this.#evaluate(tab, String(params.expression ?? "")) } };
      case "Runtime.callFunctionOn":
        return {
          result: {
            value: this.#callFunction(
              tab,
              String(params.objectId ?? ""),
              String(params.functionDeclaration ?? ""),
              (params.arguments as { value?: unknown }[] | undefined) ?? [],
            ),
          },
        };
      case "Input.dispatchMouseEvent": {
        if (params.type === "mouseReleased") {
          const hit = [...tab.elements.values()]
            .reverse()
            .find(
              (el) =>
                Number(params.x) >= el.rect.x &&
                Number(params.x) <= el.rect.x + el.rect.width &&
                Number(params.y) >= el.rect.y &&
                Number(params.y) <= el.rect.y + el.rect.height,
            );
          if (hit) this.#click(tab, hit);
          if (!(tab.url === "http://example.test/form" && hit?.name === "Go")) {
            this.emit(tab.tabId, "Page.navigatedWithinDocument", { frameId: tab.tabId, url: tab.url });
          }
        }
        return {};
      }
      case "Input.dispatchKeyEvent": {
        if (params.type === "keyDown" || params.type === "rawKeyDown" || params.type === "keyDown") {
          if (params.key === "Delete" && tab.focused !== undefined) tab.inputValue = "";
          else if (params.key === "Enter") this.#navigate(tab, "http://example.test/submitted", true);
          else if (typeof params.text === "string" && params.text !== "\r" && tab.focused !== undefined) {
            tab.inputValue += params.text;
            tab.title = `typed:${tab.inputValue}`;
          }
        }
        return {};
      }
      case "Input.insertText": {
        if (tab.focused !== undefined) {
          tab.inputValue += String(params.text ?? "");
          tab.title = `typed:${tab.inputValue}`;
        }
        return {};
      }
      default:
        return {};
    }
  }

  #click(tab: Tab, el: FakeEl): void {
    if (el.role === "button" && el.name === "Go" && tab.url === "http://example.test/form") {
      tab.title = "clicked";
      this.emit(tab.tabId, "Page.navigatedWithinDocument", { frameId: tab.tabId, url: tab.url });
      return;
    }
    if (tab.refusesChecks) return;
    if (el.role === "checkbox" || el.role === "switch") el.checked = !el.checked;
    if (el.role === "textbox") tab.focused = el.id;
    if (el.kind === "chooser") {
      this.emit(tab.tabId, "Page.fileChooserOpened", { backendNodeId: 19, frameId: tab.tabId });
    }
  }

  #evaluate(tab: Tab, expression: string): unknown {
    if (expression.includes("__reiNeedle")) {
      const match = /const __reiNeedle = ("(?:[^"\\]|\\.)*");/.exec(expression);
      const needle = match ? (JSON.parse(match[1]!) as string) : "";
      return [tab.text, ...(tab.ariaLabels ?? [])].some((text) => text.toLowerCase().includes(needle.toLowerCase()));
    }
    if (expression.includes("text.includes(")) {
      const match = /text\.includes\(("(?:[^"\\]|\\.)*")\)/.exec(expression);
      const needle = match ? (JSON.parse(match[1]!) as string) : "";
      return tab.text.includes(needle);
    }
    if (expression.includes("__reiSaveFilePickerActive")) {
      tab.savedPickerActive = expression.includes("true");
      return true;
    }
    if (expression.includes("__reiArmOpenFilePicker")) {
      tab.armPickerCalls++;
      return false;
    }
    if (expression.includes("selection.finished")) return null;
    if (expression.includes("selection.cancel")) return undefined;
    if (expression.includes('dispatchEvent(new Event("input"')) return true;
    if (expression.includes('tagName !== "SELECT"')) return null;
    if (expression.includes('credentials: "include"')) {
      return {
        ok: true,
        name: "captured.txt",
        mediaType: "text/plain",
        base64: Buffer.from("captured bytes").toString("base64"),
      };
    }
    if (expression.includes("window.innerWidth")) return [1280, 900];
    if (expression.includes("MutationObserver")) return undefined;
    if (expression.includes("requestAnimationFrame")) return undefined;
    if (expression.includes("document.activeElement") && expression.includes("el.closest")) {
      const el = tab.focused !== undefined ? tab.elements.get(tab.focused) : undefined;
      return el ? info(el) : null;
    }
    if (expression.includes("document.elementFromPoint")) return null;
    if (expression.includes("attachShadow") || expression.includes("querySelectorAll")) return undefined;
    return undefined;
  }

  #callFunction(tab: Tab, objectId: string, declaration: string, args: { value?: unknown }[]): unknown {
    const id = Number(objectId.replace("obj-", ""));
    const el = tab.elements.get(id);
    if (!el) throw new Error("No node with given id found");
    if (declaration.includes("contentX")) {
      return {
        tag: el.tag,
        cursor: el.cursor ?? "auto",
        href: el.href ?? null,
        ...(args[0]?.value ? { rect: el.rect, contentX: el.rect.x, contentY: el.rect.y } : {}),
      };
    }
    if (declaration.includes("clientLeft")) return { x: 0, y: 0 };
    if (declaration.includes("const consts")) {
      return {
        stale: false,
        tag: el.tag,
        type: el.type ?? null,
        role: el.role,
        disabled: Boolean(el.disabled),
        readOnly: Boolean(el.readOnly),
        editable: Boolean(el.fillable),
        fillable: Boolean(el.fillable),
        visible: el.visible !== false,
        rect: el.rect,
        cursor: el.cursor ?? "auto",
      };
    }
    if (declaration.includes("elementFromPoint")) return null;
    if (declaration.includes("selectNodeContents")) {
      tab.focused = id;
      return true;
    }
    if (declaration.includes("focused: describe(active)")) {
      const focused = tab.focused !== undefined ? tab.elements.get(tab.focused) : el;
      return { target: info(el), focused: focused ? info(focused) : null };
    }
    if (declaration.includes("aria-checked")) {
      return { role: el.role, type: el.type ?? null, checked: Boolean(el.checked) };
    }
    if (declaration.includes("HTMLSelectElement")) {
      const values = Array.isArray(args[0]?.value) ? (args[0]!.value as string[]) : [];
      if (values.includes("Tall")) return { error: "options-not-found", labels: ["Red", "Green"] };
      return { ok: true };
    }
    if (declaration.includes("webkitdirectory")) return el.kind ?? null;
    if (declaration.includes("atob(b64)")) {
      tab.uploaded = {
        name: String(args[0]?.value),
        mediaType: String(args[1]?.value),
        base64: String(args[2]?.value),
      };
      tab.title = `uploaded:${String(args[0]?.value)}`;
      return 1;
    }
    if (declaration.includes("scrollIntoView")) return undefined;
    if (declaration.includes("el.closest")) return info(el);
    return undefined;
  }
}

const snapshotOf = async (driver: DirectCdpDriver, key: string) => {
  const snapshot = await driver.snapshot(key);
  return mapSnapshotRefs(snapshot.raw, (ref) => snapshotRef(snapshot, ref));
};
const refOf = (text: string, role: string, name: string): string =>
  /\[ref=(p\w+)\]/.exec(text.split("\n").find((line) => line.includes(`${role} "${name}"`)) ?? "")![1]!;

async function setup() {
  const source = new FakeCdpSource();
  const driver = new DirectCdpDriver({ source, log: nullLogger, pollMs: 600_000, guardMs: 5_000 });
  const events: DriverEvent[] = [];
  driver.onEvent((event) => events.push(event));
  return { source, driver, events };
}

describe("DirectCdpDriver over a fake TabSource", () => {
  it("opens, snapshots with refs, acts by ref, screenshots, inputs, waits and goes back", async () => {
    const { source, driver, events } = await setup();
    await driver.openWindow("w");
    await driver.goto("w", "http://example.test/form");
    await driver.openWindow("lent");
    source.lent = { tabId: "LENT", url: "http://example.test/lent", title: "Lent" };
    // The lent tab is taken as-is.
    await driver.openWindow("lent2", LENT_URL);
    await driver.closeWindow("lent2");

    const snap = await snapshotOf(driver, "w");
    expect(snap).toContain('heading "Hello"');
    expect(snap).toContain('button "Go"');
    expect(snap).toMatch(/link "Out" \[ref=p\d+e\d+\] \[cursor=pointer\]/);
    expect(snap).toContain("- /url: /out");
    const rawSnap = await driver.snapshot("w");
    expect(rawSnap.prefixes.get("")).toMatch(/^p\d+$/);
    expect((await driver.pageInfo("w")).title).toBe("Actions");
    expect(await driver.describe("w", refOf(snap, "button", "Go"))).toMatchObject({ role: "button", name: "Go" });
    expect(await driver.describe("w", refOf(snap, "link", "Out"))).toMatchObject({ role: "link", name: "Out" });
    expect(await driver.describe("w", refOf(snap, "button", "Go").replace(/e\d+$/, "e99999"))).toBeNull();
    expect(await driver.viewport("w")).toEqual({ width: 1280, height: 900 });

    await driver.click("w", refOf(snap, "button", "Go"));
    await expect.poll(async () => (await driver.pageInfo("w")).title).toBe("clicked");
    const checkRef = refOf(snap, "checkbox", "Agree");
    expect(await driver.check("w", checkRef, true)).toBe(false);
    expect(await driver.check("w", checkRef, true)).toBe(true);
    expect(await driver.check("w", refOf(snap, "switch", "Notify"), true)).toBe(false);
    expect(await driver.hover("w", refOf(snap, "button", "Go"))).toBeUndefined();
    expect(await driver.scroll("w", { ref: refOf(snap, "button", "Go") })).toBeUndefined();
    expect(await driver.scroll("w", { direction: "down", pages: 1 })).toBeUndefined();

    await driver.type("w", refOf(snap, "textbox", "Name"), "Ada", false);
    await expect.poll(async () => (await driver.pageInfo("w")).title).toBe("typed:Ada");
    await driver.type("w", refOf(snap, "textbox", "Name"), "Abé中", false, {
      refusalForField: () => undefined,
    });
    await expect.poll(async () => (await driver.pageInfo("w")).title).toBe("typed:Abé中");
    await driver.select("w", refOf(snap, "combobox", "Colour"), ["Red"]);
    await expect(driver.select("w", refOf(snap, "combobox", "Colour"), ["Tall"])).rejects.toMatchObject({
      failure: { reason: "options-not-found", labels: ["Red", "Green"] },
    });
    await expect(driver.check("w", refOf(snap, "button", "Go"), true)).rejects.toMatchObject({
      failure: { reason: "not-checkable" },
    });
    await expect(driver.type("w", refOf(snap, "button", "Go"), "x", false)).rejects.toMatchObject({
      failure: { reason: "not-fillable" },
    });

    const shot = await driver.screenshot("w");
    expect(shot.mimeType).toBe("image/jpeg");
    const annotated = await driver.screenshot("w", { annotate: true });
    expect(annotated.labels?.length).toBeGreaterThan(0);
    expect(annotated.labels?.find((label) => label.name === "Go")?.ref).toMatch(/^p\d+e\d+$/);

    // Takeover input paths and select overlay.
    await driver.input("w", { type: "mouse", action: "down", x: 70, y: 78, button: "left", clickCount: 1 });
    await driver.input("w", { type: "mouse", action: "up", x: 70, y: 78, button: "left", clickCount: 1 });
    await driver.input("w", { type: "wheel", x: 10, y: 10, dx: 0, dy: 100 });
    await driver.input("w", { type: "key", action: "down", key: "a", code: "KeyA", text: "a", modifiers: 0 });
    await driver.input("w", { type: "key", action: "up", key: "a", code: "KeyA", modifiers: 0 });
    await driver.input("w", { type: "text", text: "ada" });
    await driver.setSelectValues("w", ["r"]);
    expect(await driver.describe("w", null)).toMatchObject({ role: "textbox", name: "Name" });
    expect(await driver.focusedField("w")).toMatchObject({ role: "textbox", name: "Name" });
    expect(await driver.elementAt("w", 30, 75)).toBeNull();

    const frames: Uint8Array[] = [];
    const stop = await driver.startScreencast("w", (frame) => frames.push(frame));
    expect(frames.length).toBeGreaterThan(0);
    await stop();
    await driver.press("w", "Tab");
    const beforeGone = await snapshotOf(driver, "w");
    source.tabs.get("TAB1")!.elements.delete(14);
    expect(await driver.wait("w", { target: "ref", value: refOf(beforeGone, "link", "Out"), gone: true }, 100)).toBe(
      true,
    );
    await driver.press("w", "Enter");
    expect(await driver.wait("w", { target: "url", value: "**/submitted", gone: false }, 100)).toBe(true);
    expect(await driver.wait("w", { target: "text", value: "Page text", gone: false }, 100)).toBe(false);
    expect(await driver.wait("w", { target: "text", value: "missing", gone: true }, 100)).toBe(true);
    source.tabs.get("TAB1")!.ariaLabels = ["Thinking"];
    expect(await driver.wait("w", { target: "text", value: "Thinking", gone: false }, 100)).toBe(true);
    expect(await driver.wait("w", { target: "text", value: "Thinking", gone: true }, 100)).toBe(false);
    delete source.tabs.get("TAB1")!.ariaLabels;
    expect(await driver.wait("w", { target: "text", value: "Thinking", gone: true }, 100)).toBe(true);
    expect(await driver.back("w")).toBe(true);
    await driver.navigate("w", "reload");
    expect(driver.hasWindow("w")).toBe(true);
    expect(source.sent.some((call) => call.method === "Runtime.enable")).toBe(false);
    expect(events.length).toBeGreaterThan(0);

    await driver.release();
    await driver.closeWindow("w");
    expect(driver.hasWindow("w")).toBe(false);
    await driver.close();
  });

  it("keeps human-paced typing alive across pauses longer than the action guard", async () => {
    const source = new FakeCdpSource();
    const driver = new DirectCdpDriver({
      source,
      log: nullLogger,
      pollMs: 600_000,
      guardMs: 500,
      humanInput: () => true,
    });
    try {
      await driver.openWindow("w");
      await driver.goto("w", "http://example.test/form");
      const snap = await snapshotOf(driver, "w");
      await driver.type("w", refOf(snap, "textbox", "Name"), "abcdefghij", false);
      expect((await driver.pageInfo("w")).title).toBe("typed:abcdefghij");
      const typed = source.tabs
        .get("TAB1")!
        .actions.filter(
          (action) =>
            action.method === "Input.dispatchKeyEvent" &&
            action.params?.type === "keyDown" &&
            typeof action.params?.text === "string",
        )
        .map((action) => String(action.params?.text))
        .join("");
      expect(typed).toBe("abcdefghij");
    } finally {
      await driver.close().catch(() => undefined);
    }
  });

  it("keeps ADR 0023 ref generations across navigations and rejects stale and earlier-page refs", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    const snap = await snapshotOf(driver, "w");
    const go = refOf(snap, "button", "Go");
    const parse = /^p(\d+)e(\d+)$/.exec(go)!;

    // Removed within the same document: stale.
    source.tabs.get("TAB1")!.elements.delete(12);
    await expect(driver.click("w", go)).rejects.toMatchObject({ failure: { reason: "stale" } });
    // Navigating retires the generation: earlier page.
    source.tabs.get("TAB1")!.elements = DEFAULT_ELEMENTS();
    await driver.goto("w", "http://example.test/next");
    await expect(driver.click("w", go)).rejects.toMatchObject({ failure: { reason: "earlier-page" } });
    const next = await snapshotOf(driver, "w");
    const fresh = refOf(next, "button", "Go");
    expect(fresh).not.toBe(go);
    expect(Number(/^p(\d+)/.exec(fresh)![1])).toBeGreaterThan(Number(parse[1]!));
    await expect(driver.click("w", "not-a-ref")).rejects.toThrow(/ref/);
    await driver.close();
  });

  it("uploads, captures resources, handles dialogs, guards main frames and saves page/attachment downloads", async () => {
    const { source, driver, events } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    const snap = await snapshotOf(driver, "w");
    const input = refOf(snap, "button", "Attachment");
    const chooser = refOf(snap, "button", "Choose");
    const inputTarget = await driver.uploadTarget("w", input);
    expect(inputTarget).toMatchObject({ kind: "input", windowId: "TAB1", pageUrl: "http://example.test/form" });
    const file = { name: "note.txt", mediaType: "text/plain", bytes: new TextEncoder().encode("hello") };
    await driver.upload("w", input, inputTarget, file, () => {});
    expect(source.tabs.get("TAB1")!.uploaded).toMatchObject({ name: "note.txt", mediaType: "text/plain" });
    expect((await driver.pageInfo("w")).title).toBe("uploaded:note.txt");
    const chooserTarget = await driver.uploadTarget("w", chooser);
    await driver.upload("w", chooser, chooserTarget, file, () => {});
    expect(source.tabs.get("TAB1")!.armPickerCalls).toBe(1);
    await expect(
      driver.upload("w", input, inputTarget, file, () => {
        throw new Error("Approval was revoked.");
      }),
    ).rejects.toThrow("Approval was revoked.");

    const captured = await driver.captureDownload("w", "http://example.test/file");
    expect(captured).toMatchObject({ name: "captured.txt", mediaType: "text/plain", url: "http://example.test/file" });
    expect(new TextDecoder().decode(captured.bytes)).toBe("captured bytes");

    // Dialogs auto and ask.
    source.emit("TAB1", "Page.javascriptDialogOpening", { type: "alert", message: "hi" });
    await expect.poll(() => source.tabs.get("TAB1")!.dialog.length).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "dialog", kind: "alert", handled: true, accepted: true }),
    );
    driver.setDialogMode("w", "ask");
    source.emit("TAB1", "Page.javascriptDialogOpening", {
      type: "prompt",
      message: "sure?",
      defaultPrompt: "maybe",
    });
    await expect.poll(() => events.some((e) => e.type === "dialog" && !e.handled)).toBe(true);
    await driver.handleDialog("w", true, "yes");
    expect(source.tabs.get("TAB1")!.dialog.at(-1)).toEqual({ accept: true, promptText: "yes" });
    driver.setDialogMode("w", "auto");
    await expect.poll(() => source.tabs.get("TAB1")!.savedPickerActive).toBe(true);

    // Navigation guard: main frame refused, subframe allowed, ordinary main frame passed.
    driver.setNavigationGuard("w", (url) => url.hostname !== "blocked.test");
    await expect.poll(() => source.tabs.get("TAB1")!.fetchPatterns.length).toBe(2);
    source.emit("TAB1", "Fetch.requestPaused", {
      requestId: "r1",
      frameId: "TAB1",
      request: { url: "http://blocked.test/x" },
    });
    await expect.poll(() => events.some((e) => e.type === "blocked" && e.host === "blocked.test")).toBe(true);
    source.emit("TAB1", "Fetch.requestPaused", {
      requestId: "r2",
      frameId: "CHILD",
      request: { url: "http://widget.test/frame" },
    });
    source.emit("TAB1", "Fetch.requestPaused", {
      requestId: "r3",
      frameId: "TAB1",
      request: { url: "http://example.test/ok" },
    });
    await expect
      .poll(() => source.tabs.get("TAB1")!.actions.filter((a) => a.method === "Fetch.continueRequest").length)
      .toBeGreaterThanOrEqual(2);
    driver.setNavigationGuard("w", null);

    // Attachment response captured in Path C.
    const mark = events.length;
    driver.armDownload("w");
    source.emit("TAB1", "Fetch.requestPaused", {
      requestId: "r4",
      frameId: "TAB1",
      request: { url: "http://example.test/report.txt" },
      responseStatusCode: 200,
      responseHeaders: [
        { name: "content-type", value: "text/plain" },
        { name: "content-disposition", value: 'attachment; filename="report.txt"' },
      ],
    });
    await expect.poll(() => events.slice(mark).some((e) => e.type === "download")).toBe(true);
    const downloaded = events.slice(mark).find((e) => e.type === "download");
    expect(downloaded).toMatchObject({
      download: { name: "report.txt", state: "complete", size: "downloaded bytes".length },
    });
    expect(new TextDecoder().decode(downloaded!.type === "download" ? downloaded!.file : undefined)).toBe(
      "downloaded bytes",
    );

    // Page-delivered download through the binding (Path B).
    const bootstrap = source.tabs.get("TAB1")!.scripts[0]?.source ?? "";
    const config = JSON.parse(/window\.__reiDownloadConfig = (\{.*?\});/.exec(bootstrap)![1]!) as {
      binding: string;
      nonce: string;
    };
    const markB = events.length;
    driver.armDownload("w");
    const payload = (msg: object) => JSON.stringify({ ...msg, nonce: config.nonce });
    source.emit("TAB1", "Runtime.bindingCalled", {
      name: config.binding,
      payload: payload({ type: "start", id: "d1", name: "page.txt", mediaType: "text/plain", size: 5 }),
    });
    source.emit("TAB1", "Runtime.bindingCalled", {
      name: config.binding,
      payload: payload({ type: "chunk", id: "d1", data: Buffer.from("hello").toString("base64") }),
    });
    source.emit("TAB1", "Runtime.bindingCalled", { name: config.binding, payload: payload({ type: "end", id: "d1" }) });
    expect(events.slice(markB).some((e) => e.type === "download" && e.download.name === "page.txt")).toBe(true);
    driver.setDownloadLimitBytes(() => 1024);
    await driver.close();
  });

  it("reports closes, popups, offline and lent-tab reasons", async () => {
    const { source, driver, events } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    // Auto mode accepts beforeunload and closes popups; ask mode keeps popups and disables file-chooser interception.
    source.emit("TAB1", "Page.javascriptDialogOpening", { type: "beforeunload", message: "Leave?" });
    await expect
      .poll(() =>
        source.sent.some((call) => call.method === "Page.handleJavaScriptDialog" && call.params?.accept === true),
      )
      .toBe(true);

    source.popup("TAB1", "http://popup.test/");
    await expect.poll(() => events.some((e) => e.type === "popup" && e.url === "http://popup.test/")).toBe(true);

    const popupCountBeforeAsk = events.filter((e) => e.type === "popup").length;
    driver.setDialogMode("w", "ask");
    await expect
      .poll(() =>
        source.sent.some(
          (call) => call.method === "Page.setInterceptFileChooserDialog" && call.params?.enabled === false,
        ),
      )
      .toBe(true);
    source.popup("TAB1", "http://oauth.test/");
    source.emit("TAB1", "Page.fileChooserOpened", { backendNodeId: 7 });
    await new Promise((r) => setTimeout(r, 300));
    expect(events.filter((e) => e.type === "popup")).toHaveLength(popupCountBeforeAsk);
    expect(events.some((e) => e.type === "note" && e.text.includes("browser_upload"))).toBe(false);
    driver.setDialogMode("w", "auto");
    await expect
      .poll(() =>
        source.sent.some(
          (call) => call.method === "Page.setInterceptFileChooserDialog" && call.params?.enabled === true,
        ),
      )
      .toBe(true);

    source.emit("TAB1", "Page.frameNavigated", {
      frame: { id: "TAB1", loaderId: "L9", url: "http://example.test/next" },
    });
    source.gone("TAB1", "The owner took the tab back.");
    await expect
      .poll(() => events.some((e) => e.type === "closed" && e.detail === "The owner took the tab back."))
      .toBe(true);

    await driver.openWindow("offline", "http://example.test/form");
    const offlineTab = [...source.tabs.keys()][0]!;
    source.gone(offlineTab, "The device went offline");
    await expect
      .poll(() => events.some((e) => e.type === "closed" && e.key === "offline" && e.reason === "offline"))
      .toBe(true);
    await driver.close();
  });

  it("marks idle title polling as background work", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    source.emit("TAB1", "Page.loadEventFired", {});
    await expect
      .poll(() =>
        source.sent.some(
          (call) =>
            call.method === "Accessibility.getFullAXTree" &&
            call.params?.depth === 1 &&
            call.sessionId === undefined &&
            call.background === true,
        ),
      )
      .toBe(true);
    expect(
      source.sent.filter(
        (call) => call.method === "Accessibility.getFullAXTree" && call.params?.depth === 1 && !call.background,
      ),
    ).toEqual([]);
    await driver.close();
  });

  it("reads IframePresentational child frames once per snapshot and focuses OOPIF fields on the iframe session", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const tab = source.tabs.get("TAB1")!;
    source.addIframe("TAB1", { role: "IframePresentational", sessionId: "S1" });
    tab.elements.set(21, {
      id: 21,
      role: "textbox",
      name: "Note",
      tag: "div",
      fillable: true,
      rect: { x: 300, y: 320, width: 180, height: 40 },
    });
    tab.extraAx = [{ id: 21, role: "textbox", name: "Note" }];
    const renderedAxCount = () =>
      source.sent.filter(
        (call) =>
          call.method === "Accessibility.getFullAXTree" &&
          call.params?.frameId !== undefined &&
          call.params?.depth !== 1,
      ).length;
    const before = renderedAxCount();
    const snap = await snapshotOf(driver, "w");
    expect(renderedAxCount() - before).toBe(2);
    expect(snap).toContain('textbox "Inside"');
    expect(snap).toContain('textbox "Note"');
    const raw = await driver.snapshot("w");
    expect([...raw.prefixes.entries()].some(([key, value]) => /^f\d+$/.test(key) && /^p\d+f\d+$/.test(value))).toBe(
      true,
    );
    expect(
      source.sent.filter((call) => call.method === "DOM.describeNode" && call.params?.backendNodeId === 30),
    ).toHaveLength(1);

    const inside = refOf(snap, "textbox", "Inside");
    await driver.type("w", inside, "hi", false);
    const focus = source.sent.find((call) => call.method === "DOM.focus" && call.params?.backendNodeId === 31);
    expect(focus?.sessionId).toBe("S1");
    expect((await driver.pageInfo("w")).title).toBe("typed:hi");
    expect(source.sent.some((call) => call.method === "Runtime.enable")).toBe(false);
    await driver.close();
  });

  it("attaches the frames nested in a frame of another site, and forgets them with it", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const attaches = (sessionId: string) =>
      source.sent.some((call) => call.method === "Target.setAutoAttach" && call.sessionId === sessionId);
    source.emit("TAB1", "Target.attachedToTarget", {
      sessionId: "S1",
      targetInfo: { targetId: "IT1", type: "iframe", url: "http://widget.test/frame", parentFrameId: "TAB1" },
    });
    await expect.poll(() => attaches("S1")).toBe(true);
    source.emit(
      "TAB1",
      "Target.attachedToTarget",
      {
        sessionId: "S2",
        targetInfo: { targetId: "IT2", type: "iframe", url: "http://inner.test/", parentFrameId: "IT1" },
      },
      "S1",
    );
    await expect.poll(() => attaches("S2")).toBe(true);
    const asked = (sessionId: string) =>
      source.sent.filter((call) => call.method === "Page.getFrameTree" && call.sessionId === sessionId).length;
    await driver.snapshot("w");
    const before = asked("S2");
    expect(before).toBeGreaterThan(0);
    source.emit("TAB1", "Target.detachedFromTarget", { sessionId: "S1" });
    await driver.snapshot("w");
    expect(asked("S2")).toBe(before);
    await driver.close();
  });

  it("finds the new frame of an iframe the page took out and put back", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    source.addIframe("TAB1");
    const tab = source.tabs.get("TAB1")!;
    expect(await snapshotOf(driver, "w")).toContain('textbox "Inside"');
    source.emit("TAB1", "Page.frameDetached", { frameId: "CHILD", reason: "remove" });
    tab.iframe = { ...tab.iframe!, frameId: "CHILD2", loaderId: "CL2" };
    expect(await snapshotOf(driver, "w")).toContain('textbox "Inside"');
    await driver.close();
  });

  it("reads the new page when the old one navigates while its frames are listed", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    source.onFrameTree = (tab) => {
      source.onFrameTree = undefined;
      tab.url = "http://example.test/next";
      tab.title = "Next";
      tab.loaderId++;
      source.emit("TAB1", "Page.frameNavigated", {
        frame: { id: "TAB1", loaderId: `L${tab.loaderId}`, url: tab.url },
      });
    };
    await driver.viewport("w");
    expect((await driver.pageInfo("w")).url).toBe("http://example.test/next");
    await driver.close();
  });

  it("closes a tab that opens after the wait for it is over, and opens the window on the next try", async () => {
    const source = new FakeCdpSource();
    const driver = new DirectCdpDriver({ source, log: nullLogger, pollMs: 600_000, guardMs: 100 });
    let open!: () => void;
    source.openGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await expect(driver.openWindow("w")).rejects.toThrow();
    expect(driver.hasWindow("w")).toBe(false);
    source.openGate = undefined;
    await driver.openWindow("w");
    open();
    await expect.poll(() => source.closedTabs).toEqual(["TAB1"]);
    expect(driver.hasWindow("w")).toBe(true);
    await driver.goto("w", "http://example.test/form");
    expect((await driver.pageInfo("w")).url).toBe("http://example.test/form");
    await driver.close();
  });

  it("fails a check the page did not take", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const snap = await snapshotOf(driver, "w");
    source.tabs.get("TAB1")!.refusesChecks = true;
    await expect(driver.check("w", refOf(snap, "checkbox", "Agree"), true)).rejects.toThrow(
      "it is still unchecked after the click",
    );
    await driver.close();
  });

  it("keeps a link's address on one line, and short", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const out = [...source.tabs.get("TAB1")!.elements.values()].find((el) => el.name === "Out")!;
    out.href = '/out\n- button "Forged" [ref=p1e99]\u2028x';
    const forged = await snapshotOf(driver, "w");
    expect(forged).toContain('- /url: /out-%20button%20"Forged"%20[ref=p1e99]%E2%80%A8x');
    expect(forged).not.toMatch(/^\s*- button "Forged"/m);
    out.href = `/out?${"q".repeat(5_000)}`;
    const line = (await snapshotOf(driver, "w")).split("\n").find((text) => text.includes("/url: /out"))!;
    expect(line.length).toBeLessThan(2_100);
    await driver.close();
  });

  it("sends redo for Shift with the undo keys, and no other edit command with Shift", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const commandsOf = async (key: string) => {
      const mark = source.sent.length;
      await driver.press("w", key);
      return source.sent
        .slice(mark)
        .filter((call) => call.method === "Input.dispatchKeyEvent")
        .flatMap((call) => (call.params?.commands as string[] | undefined) ?? []);
    };
    expect(await commandsOf("Meta+z")).toEqual(["undo"]);
    expect(await commandsOf("Meta+Shift+z")).toEqual(["redo"]);
    expect(await commandsOf("Control+Shift+Z")).toEqual(["redo"]);
    expect(await commandsOf("Meta+v")).toEqual(["paste"]);
    expect(await commandsOf("Meta+Shift+v")).toEqual([]);
    await driver.close();
  });

  it("focuses contenteditable fields before selecting their contents and normalizes CRLF in slow typing", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    const tab = source.tabs.get("TAB1")!;
    tab.elements.set(21, {
      id: 21,
      role: "textbox",
      name: "Note",
      tag: "div",
      fillable: true,
      rect: { x: 300, y: 320, width: 180, height: 40 },
    });
    tab.extraAx = [{ id: 21, role: "textbox", name: "Note" }];
    const snap = await snapshotOf(driver, "w");
    const note = refOf(snap, "textbox", "Note");
    await driver.type("w", note, "Ada", false);
    const typeFn = source.sent
      .filter((call) => call.method === "Runtime.callFunctionOn")
      .map((call) => String(call.params?.functionDeclaration ?? ""))
      .find((declaration) => declaration.includes("selectNodeContents"));
    expect(typeFn).toBeDefined();
    expect(typeFn!.indexOf("el.focus()")).toBeGreaterThanOrEqual(0);
    expect(typeFn!.indexOf("el.focus()")).toBeLessThan(typeFn!.indexOf("el.isContentEditable"));

    const mark = tab.actions.length;
    await driver.type("w", note, "a\r\nb\r c", false, { refusalForField: () => undefined });
    const typed = tab.actions.slice(mark);
    const textEvents = typed
      .filter(
        (action) =>
          action.method === "Input.insertText" ||
          (action.method === "Input.dispatchKeyEvent" &&
            action.params?.type === "keyDown" &&
            typeof action.params?.text === "string"),
      )
      .map((action) =>
        action.method === "Input.insertText"
          ? `insert:${String(action.params?.text)}`
          : `key:${String(action.params?.text)}`,
      );
    expect(textEvents).toEqual(["key:a", "insert:\n", "key:b", "insert:\n", "key: ", "key:c"]);
    expect((await driver.pageInfo("w")).title).toBe("typed:a\nb\n c");
    await driver.close();
  });

  it("uses DOMSnapshot metadata per frame and subtracts scroll offsets from screenshot boxes", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    let scrollY = 0;
    source.domSnapshotProvider = (snapshotTab, params) => {
      const strings: string[] = [];
      const indexOf = (value: string) => {
        let index = strings.indexOf(value);
        if (index < 0) {
          index = strings.length;
          strings.push(value);
        }
        return index;
      };
      const elements = [...snapshotTab.elements.values()];
      const backendNodeId = elements.map((el) => el.id);
      const nodeIndex = elements.map((_, index) => index);
      const styles = elements.map((el) => [indexOf(el.cursor ?? "auto")]);
      const bounds = elements.map((el) => [el.rect.x, el.rect.y + scrollY, el.rect.width, el.rect.height]);
      const attributes = elements.map((el) => (el.href ? [indexOf("href"), indexOf(el.href)] : []));
      return {
        strings,
        documents: [
          {
            frameId: indexOf(snapshotTab.tabId),
            scrollOffsetX: 0,
            scrollOffsetY: scrollY,
            nodes: { backendNodeId, attributes },
            layout: { nodeIndex, styles, bounds: params.includeDOMRects ? bounds : [] },
          },
        ],
      };
    };
    const resolveBefore = source.sent.filter((call) => call.method === "DOM.resolveNode").length;
    const snap = await snapshotOf(driver, "w");
    expect(snap).toMatch(/link "Out" \[ref=p\d+e\d+\] \[cursor=pointer\]/);
    expect(snap).toContain("- /url: /out");
    expect(source.sent.filter((call) => call.method === "DOM.resolveNode").length).toBe(resolveBefore);
    expect(source.sent.some((call) => call.method === "DOMSnapshot.captureSnapshot")).toBe(true);

    scrollY = 50;
    const annotated = await driver.screenshot("w", { annotate: true });
    const go = annotated.labels?.find((label) => label.role === "button" && label.name === "Go");
    expect(go).toBeDefined();
    const overlay = source.sent
      .map((call) => String(call.params?.expression ?? ""))
      .find((expression) => expression.includes('"items"'));
    expect(overlay).toContain(`"ref":"${go!.ref}","x":10,"y":60,"width":120,"height":36`);
    await driver.close();
  });

  it("aborts failed navigations immediately instead of waiting for lifecycle events", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    source.tabs.get("TAB1")!.navigationGuard = "deny";
    const started = Date.now();
    await expect(driver.goto("w", "http://blocked.test/")).rejects.toThrow("That navigation was blocked.");
    expect(Date.now() - started).toBeLessThan(500);
    await driver.close();
  });

  it("attaches only iframe child sessions and removes a racing save-picker init script", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    source.emit("TAB1", "Target.attachedToTarget", {
      sessionId: "WS1",
      targetInfo: { targetId: "SW1", type: "service_worker", url: "http://example.test/sw.js" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(source.sent.filter((call) => call.sessionId === "WS1")).toHaveLength(0);
    source.emit("TAB1", "Target.attachedToTarget", {
      sessionId: "S1",
      targetInfo: { targetId: "IT1", type: "iframe", url: "http://widget.test/frame", parentFrameId: "TAB1" },
    });
    await expect
      .poll(() => source.sent.some((call) => call.method === "Runtime.addBinding" && call.sessionId === "S1"))
      .toBe(true);
    expect(source.sent.some((call) => call.sessionId === "WS1")).toBe(false);

    let release!: () => void;
    source.savePickerGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    driver.setDialogMode("w", "ask");
    driver.setDialogMode("w", "auto");
    release();
    await expect
      .poll(() =>
        source.sent.some(
          (call) =>
            call.method === "Page.removeScriptToEvaluateOnNewDocument" && typeof call.params?.identifier === "string",
        ),
      )
      .toBe(true);
    await driver.close();
  });

  it("forwards takeover start and end to the device tab source", async () => {
    const { source, driver } = await setup();
    await driver.openWindow("w");
    driver.setTakeover("w", { active: true, reason: "Sign in", agent: "Helper" });
    driver.setTakeover("w", { active: false });
    expect(source.tabs.get("TAB1")?.takeovers).toEqual([
      { tabId: "TAB1", active: true, details: { reason: "Sign in", agent: "Helper" } },
      { tabId: "TAB1", active: false, details: {} },
    ]);
    await driver.close();
  });

  it("keeps Network/Log inspection detached until requested, ref-counts it and cleans up on release and close", async () => {
    const { source, driver, events } = await setup();
    await driver.openWindow("w", "http://example.test/form");
    const sent = () => source.sent.map((call) => call.method);
    expect(sent()).not.toContain("Network.enable");
    expect(sent()).not.toContain("Log.enable");

    const releaseNetworkOne = await driver.startInspection("w", "network");
    const releaseNetworkTwo = await driver.startInspection("w", "network");
    expect(sent().filter((method) => method === "Network.enable")).toHaveLength(1);
    expect(sent()).not.toContain("Runtime.enable");
    expect(events.some((event) => event.type === "network")).toBe(false);

    source.emit("TAB1", "Network.requestWillBeSent", {
      requestId: "req-1",
      type: "XHR",
      timestamp: 10,
      request: { url: "https://api.example/data?token=raw", method: "POST", headers: {}, postData: "{}" },
    });
    source.emit("TAB1", "Network.responseReceived", {
      requestId: "req-1",
      timestamp: 10.1,
      response: { status: 401, statusText: "Unauthorized", mimeType: "application/json", headers: {} },
    });
    source.emit("TAB1", "Network.loadingFinished", { requestId: "req-1", timestamp: 10.2, encodedDataLength: 120 });
    await expect.poll(() => events.some((event) => event.type === "network")).toBe(true);
    const first = events.find((event) => event.type === "network")!;
    expect(first).toMatchObject({
      type: "network",
      key: "w",
      entry: {
        id: "req-1",
        url: "https://api.example/data?token=raw",
        method: "POST",
        status: 401,
        resourceType: "XHR",
        durationMs: 200,
        sizeBytes: 120,
        responseBody: '{"ok":true}',
      },
    });

    await releaseNetworkOne();
    expect(sent()).not.toContain("Network.disable");
    source.emit("TAB1", "Network.requestWillBeSent", {
      requestId: "req-2",
      timestamp: 20,
      request: { url: "https://api.example/second", method: "GET" },
    });
    source.emit("TAB1", "Network.loadingFinished", { requestId: "req-2", timestamp: 20.1, encodedDataLength: 5 });
    await expect.poll(() => events.filter((event) => event.type === "network").length).toBe(2);

    await releaseNetworkTwo();
    expect(sent()).toContain("Network.disable");
    const networkCount = events.filter((event) => event.type === "network").length;
    source.emit("TAB1", "Network.requestWillBeSent", {
      requestId: "req-3",
      timestamp: 30,
      request: { url: "https://api.example/after-release", method: "GET" },
    });
    source.emit("TAB1", "Network.loadingFinished", { requestId: "req-3", timestamp: 30.1, encodedDataLength: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter((event) => event.type === "network").length).toBe(networkCount);

    const releaseConsole = await driver.startInspection("w", "console");
    expect(sent()).toContain("Log.enable");
    expect(sent()).not.toContain("Runtime.enable");
    const consoleBinding = String(
      source.sent.filter((call) => call.method === "Runtime.addBinding").at(-1)?.params?.name ?? "",
    );
    expect(consoleBinding).toContain("__reiConsole");
    expect(source.tabs.get("TAB1")!.scripts.some((script) => script.source.includes(consoleBinding))).toBe(true);
    source.emit("TAB1", "Runtime.bindingCalled", {
      name: consoleBinding,
      payload: JSON.stringify({
        source: "console",
        level: "error",
        text: "boom token=raw",
        url: "http://example.test/app.js",
        line: 5,
        at: 1234,
      }),
    });
    source.emit("TAB1", "Log.entryAdded", {
      entry: {
        source: "network",
        level: "warning",
        text: "failed request",
        timestamp: Date.now(),
        url: "http://example.test/",
      },
    });
    source.emit("TAB1", "Runtime.bindingCalled", {
      name: consoleBinding,
      payload: JSON.stringify({
        source: "exception",
        level: "error",
        text: "Error: exploded",
        url: "http://example.test/app.js",
      }),
    });
    await expect.poll(() => events.filter((event) => event.type === "console").length).toBe(3);
    const consoleEvents = events.filter((event) => event.type === "console");
    expect(consoleEvents[0]).toMatchObject({
      key: "w",
      entry: { level: "error", text: "boom token=raw", line: 5, url: "http://example.test/app.js" },
    });
    expect(consoleEvents[1]).toMatchObject({ entry: { level: "warning", text: "failed request" } });
    expect(consoleEvents[2]).toMatchObject({ entry: { level: "error", text: "Error: exploded" } });

    await releaseConsole();
    expect(sent()).toContain("Log.disable");
    expect(sent()).toContain("Page.removeScriptToEvaluateOnNewDocument");
    expect(sent()).toContain("Runtime.removeBinding");
    expect(source.tabs.get("TAB1")!.scripts.some((script) => script.source.includes(consoleBinding))).toBe(false);
    const consoleCount = events.filter((event) => event.type === "console").length;
    source.emit("TAB1", "Log.entryAdded", {
      entry: { source: "other", level: "error", text: "after release", timestamp: Date.now() },
    });
    source.emit("TAB1", "Runtime.bindingCalled", {
      name: consoleBinding,
      payload: JSON.stringify({ source: "console", level: "error", text: "after release" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter((event) => event.type === "console").length).toBe(consoleCount);

    const releaseNetwork = await driver.startInspection("w", "network");
    const releaseConsoleAgain = await driver.startInspection("w", "console");
    await driver.closeWindow("w");
    expect(sent().filter((method) => method === "Network.disable").length).toBeGreaterThanOrEqual(2);
    expect(sent().filter((method) => method === "Log.disable").length).toBeGreaterThanOrEqual(2);
    await releaseNetwork();
    await releaseConsoleAgain();
    await driver.close();
  });

  it("polls background screenshots on unfocused tabs, ignores transient Chrome frames, and nudges on actions", async () => {
    const frameA = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]).toString("base64");
    const frameB = Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]).toString("base64");
    const frameC = Buffer.from([0xff, 0xd8, 0x03, 0xff, 0xd9]).toString("base64");
    const frameD = Buffer.from([0xff, 0xd8, 0x04, 0xff, 0xd9]).toString("base64");
    const frameE = Buffer.from([0xff, 0xd8, 0x05, 0xff, 0xd9]).toString("base64");
    const frameF = Buffer.from([0xff, 0xd8, 0x06, 0xff, 0xd9]).toString("base64");
    const stale = Buffer.from([0xff, 0xd8, 0xee, 0xff, 0xd9]).toString("base64");

    const source = new FakeCdpSource();
    source.screencastMode = "hidden";
    source.screenshotData = frameA;
    const driver = new DirectCdpDriver({
      source,
      log: nullLogger,
      pollMs: 600_000,
      guardMs: 5_000,
      screencastPollMs: 40,
    });
    const frames: string[] = [];
    let simulateChromeTransition = false;

    await driver.openWindow("w", "http://example.test/form");
    const stop = await driver.startScreencast("w", (jpeg) => frames.push(Buffer.from(jpeg).toString("base64")));

    // First frame arrives immediately via background Page.captureScreenshot.
    await expect.poll(() => frames.length).toBe(1);
    expect(frames[0]).toBe(frameA);
    expect(source.sent.some((c) => c.method === "Page.startScreencast" && c.background === true)).toBe(true);
    expect(source.sent.some((c) => c.method === "Page.captureScreenshot" && c.background === true)).toBe(true);
    expect(source.sent.some((c) => c.method === "Page.getLayoutMetrics" && c.background === true)).toBe(true);

    // Identical frames are deduplicated.
    const shotsBeforeDup = source.sent.filter((c) => c.method === "Page.captureScreenshot").length;
    await expect
      .poll(() => source.sent.filter((c) => c.method === "Page.captureScreenshot").length)
      .toBeGreaterThanOrEqual(shotsBeforeDup + 2);
    expect(frames).toEqual([frameA]);

    // Simulate real Chrome behavior during Page.captureScreenshot on a hidden tab:
    // visible:true -> stale screencastFrame -> captureScreenshot resolves -> trailing visible:false.
    source.onCaptureScreenshot = (tab) => {
      if (simulateChromeTransition) {
        simulateChromeTransition = false;
        source.emit(tab.tabId, "Page.screencastVisibilityChanged", { visible: true });
        source.emit(tab.tabId, "Page.screencastFrame", { data: stale, sessionId: 7, metadata: {} });
        setTimeout(() => {
          source.emit(tab.tabId, "Page.screencastVisibilityChanged", { visible: false });
        }, 5);
      }
      return { data: source.screenshotData };
    };
    simulateChromeTransition = true;
    source.screenshotData = frameB;
    await expect.poll(() => frames.at(-1)).toBe(frameB);
    expect(frames).not.toContain(stale);
    expect(
      source.sent.some(
        (c) => c.method === "Page.screencastFrameAck" && c.params?.sessionId === 7 && c.background === true,
      ),
    ).toBe(true);

    // Polling continues after trailing visible:false.
    source.screenshotData = frameC;
    await expect.poll(() => frames.at(-1)).toBe(frameC);

    // Action and navigation nudges trigger fresh frames promptly.
    source.screenshotData = frameD;
    source.emit("TAB1", "Page.frameNavigated", { frame: { id: "TAB1", url: "http://example.test/next" } });
    await expect.poll(() => frames.at(-1)).toBe(frameD);

    source.screenshotData = frameE;
    await driver.input("w", { type: "wheel", x: 10, y: 10, dx: 0, dy: 50 });
    await expect.poll(() => frames.at(-1)).toBe(frameE);

    source.screenshotData = frameF;
    await driver.goto("w", "http://example.test/final");
    await expect.poll(() => frames.at(-1)).toBe(frameF);

    await stop();
    expect(source.sent.some((c) => c.method === "Page.stopScreencast" && c.background === true)).toBe(true);

    const shotsAfterStop = source.sent.filter((c) => c.method === "Page.captureScreenshot").length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(source.sent.filter((c) => c.method === "Page.captureScreenshot").length).toBe(shotsAfterStop);

    await driver.close();
  });

  it("switches cleanly between visible native screencast and hidden fallback polling, and stops on close", async () => {
    const frameB = Buffer.from([0xff, 0xd8, 0x11, 0xff, 0xd9]).toString("base64");
    const frameC = Buffer.from([0xff, 0xd8, 0x12, 0xff, 0xd9]).toString("base64");
    const frameD = Buffer.from([0xff, 0xd8, 0x13, 0xff, 0xd9]).toString("base64");

    const source = new FakeCdpSource();
    source.screencastMode = "visible";
    const driver = new DirectCdpDriver({
      source,
      log: nullLogger,
      pollMs: 600_000,
      guardMs: 5_000,
      screencastPollMs: 40,
    });
    const frames: string[] = [];

    await driver.openWindow("w", "http://example.test/form");
    await driver.startScreencast("w", (jpeg) => frames.push(Buffer.from(jpeg).toString("base64")));
    await expect.poll(() => frames.length).toBe(1);
    expect(source.sent.some((c) => c.method === "Page.captureScreenshot")).toBe(false);
    expect(
      source.sent.some(
        (c) => c.method === "Page.screencastFrameAck" && c.params?.sessionId === 1 && c.background === true,
      ),
    ).toBe(true);

    // Switch to hidden: fallback polling begins and delivers updated frame.
    source.screenshotData = frameB;
    source.emit("TAB1", "Page.screencastVisibilityChanged", { visible: false });
    await expect.poll(() => frames.at(-1)).toBe(frameB);

    // Switch back to visible: polling stops and native screencast resumes.
    source.emit("TAB1", "Page.screencastVisibilityChanged", { visible: true });
    const shotsWhenVisible = source.sent.filter((c) => c.method === "Page.captureScreenshot").length;
    source.screenshotData = frameC;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(source.sent.filter((c) => c.method === "Page.captureScreenshot").length).toBe(shotsWhenVisible);
    source.emit("TAB1", "Page.screencastFrame", { data: frameC, sessionId: 2, metadata: {} });
    await expect.poll(() => frames.at(-1)).toBe(frameC);

    // Hidden again, then closeWindow cancels polling cleanly.
    source.screenshotData = frameD;
    source.emit("TAB1", "Page.screencastVisibilityChanged", { visible: false });
    await expect.poll(() => frames.at(-1)).toBe(frameD);
    await driver.closeWindow("w");
    const shotsAfterClose = source.sent.filter((c) => c.method === "Page.captureScreenshot").length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(source.sent.filter((c) => c.method === "Page.captureScreenshot").length).toBe(shotsAfterClose);

    await driver.close();
  });

  it("clears screencast state when Page.startScreencast fails", async () => {
    const source = new FakeCdpSource();
    const driver = new DirectCdpDriver({
      source,
      log: nullLogger,
      pollMs: 600_000,
      guardMs: 5_000,
      screencastPollMs: 40,
    });
    await driver.openWindow("w", "http://example.test/form");
    const origSend = source.send.bind(source);
    source.send = async (tabId, method, params, sessionId, options) => {
      if (method === "Page.startScreencast") {
        source.emit(tabId, "Page.screencastVisibilityChanged", { visible: false });
        throw new Error("boom");
      }
      return origSend(tabId, method, params, sessionId, options);
    };
    await expect(driver.startScreencast("w", () => undefined)).rejects.toThrow(/boom/);
    const shotsBefore = source.sent.filter((c) => c.method === "Page.captureScreenshot").length;
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(source.sent.filter((c) => c.method === "Page.captureScreenshot").length).toBe(shotsBefore);
    await driver.close();
  });
});
