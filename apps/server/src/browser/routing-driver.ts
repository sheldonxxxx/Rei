// One BrowserDriver over Rei's own browser and the owners' browsers on linked devices (ADR 0033, spec §4.5): each
// window key is routed to the driver it was opened on. A device's driver is made when a window is first opened on it
// and torn down when the device goes offline or stops lending its browser; its windows then close with reason
// "offline" or "withdrawn".
import type { DeviceLinks } from "../devices/links.ts";
import type { Logger } from "../util/log.ts";
import type { DeviceDownload, DeviceDownloadStart } from "./device-tab-source.ts";
import type {
  BrowserDriver,
  BrowserGeolocation,
  BrowserScroll,
  BrowserSnapshot,
  BrowserUploadTarget,
  BrowserWait,
  DriverEvent,
  ElementInfo,
  HtmlPreviewOptions,
  HtmlPreviewResult,
  InspectionKind,
  PageInfo,
  PointerInput,
  SlowTyping,
  Viewport,
} from "./driver.ts";

/** A device's browser as the routing driver uses it; the node layer makes it (a relay and a CDP driver). */
export interface DeviceBrowser {
  readonly driver: BrowserDriver;
  /** Downloads from the device's windows, with the window key they came from (undefined: none of ours). */
  onDownload(listener: (key: string | undefined, download: DeviceDownload) => void): () => void;
  /** Downloads that just started on the device, with the window key they belong to. */
  onDownloadStart(listener: (key: string | undefined, start: DeviceDownloadStart) => void): () => void;
  /** The owner pressed Continue on an in-Chrome takeover card, with its window key. */
  onTakeoverContinue(listener: (key: string) => void): () => void;
  /** Acknowledges a device staging cleanup decision (saved to Library or retained on device). */
  ackDownload(downloadId: string | number, saved: boolean): void;
  close(): Promise<void>;
}

export interface RoutingDriverDeps {
  container: BrowserDriver;
  links: DeviceLinks;
  log: Logger;
  device(deviceId: string): DeviceBrowser;
}

/** A device id or label that is not lending its browser now. */
export class DeviceBrowserUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceBrowserUnavailable";
  }
}

interface Device {
  browser: DeviceBrowser;
  off: (() => void)[];
}

export class RoutingBrowserDriver implements BrowserDriver {
  readonly #container: BrowserDriver;
  readonly #links: DeviceLinks;
  readonly #log: Logger;
  readonly #make: (deviceId: string) => DeviceBrowser;
  /** Window key → the device it is on; absent: Rei's own browser. */
  readonly #routes = new Map<string, string>();
  readonly #devices = new Map<string, Device>();
  readonly #listeners = new Set<(event: DriverEvent) => void>();
  readonly #downloads = new Set<(key: string, download: DeviceDownload) => void>();
  readonly #downloadStarts = new Set<(key: string, start: DeviceDownloadStart) => void>();
  readonly #off: (() => void)[];
  #downloadLimit: (() => number) | undefined;
  readonly previewHtml?: (opts: HtmlPreviewOptions) => Promise<HtmlPreviewResult>;

  constructor(deps: RoutingDriverDeps) {
    this.#container = deps.container;
    this.#links = deps.links;
    this.#log = deps.log;
    this.#make = deps.device;
    const container = deps.container;
    if (container.previewHtml) this.previewHtml = (opts) => container.previewHtml!(opts);
    this.#off = [
      container.onEvent((event) => {
        if (!this.#routes.has(event.key)) this.#emit(event);
      }),
      deps.links.onChange((deviceId) => this.#changed(deviceId)),
    ];
  }

  /** The device a window is on; undefined for Rei's own browser. */
  deviceOf(key: string): string | undefined {
    return this.#routes.get(key);
  }

  /** Downloads that came from a device window (the key is the window's). */
  onDownload(listener: (key: string, download: DeviceDownload) => void): () => void {
    this.#downloads.add(listener);
    return () => this.#downloads.delete(listener);
  }

  /** Downloads that just started in a device window. */
  onDownloadStart(listener: (key: string, start: DeviceDownloadStart) => void): () => void {
    this.#downloadStarts.add(listener);
    return () => this.#downloadStarts.delete(listener);
  }

  /** Tells the device whether a completed download reached Library. */
  ackDownload(key: string, downloadId: string | number, saved: boolean): void {
    const deviceId = this.#routes.get(key);
    if (deviceId === undefined) return;
    this.#devices.get(deviceId)?.browser.ackDownload(downloadId, saved);
  }

  onEvent(listener: (event: DriverEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async openWindow(key: string, url?: string, device?: string): Promise<PageInfo> {
    const current = this.#routes.get(key);
    // Another browser than the window's: its old window closes first.
    if (current !== device) {
      const old = this.#for(key);
      if (old.hasWindow(key)) await old.closeWindow(key).catch(() => undefined);
      this.#routes.delete(key);
    }
    if (device === undefined) return this.#container.openWindow(key, url);
    if (!this.#links.online(device) || !this.#links.offers(device)?.browser)
      throw new DeviceBrowserUnavailable("That device is not lending its browser now.");
    const { browser } = this.#device(device);
    this.#routes.set(key, device);
    try {
      return await browser.driver.openWindow(key, url);
    } catch (error) {
      if (this.#routes.get(key) === device) this.#routes.delete(key);
      throw error;
    }
  }

  async closeWindow(key: string): Promise<void> {
    const driver = this.#for(key);
    this.#routes.delete(key);
    await driver.closeWindow(key);
  }

  hasWindow(key: string): boolean {
    return this.#for(key).hasWindow(key);
  }
  pageInfo(key: string): Promise<PageInfo> {
    return this.#for(key).pageInfo(key);
  }
  viewport(key: string): Promise<Viewport> {
    return this.#for(key).viewport(key);
  }
  goto(key: string, url: string): Promise<PageInfo> {
    return this.#for(key).goto(key, url);
  }
  snapshot(key: string): Promise<BrowserSnapshot> {
    return this.#for(key).snapshot(key);
  }
  wait(key: string, condition: BrowserWait, timeoutMs: number): Promise<boolean> {
    return this.#for(key).wait(key, condition, timeoutMs);
  }
  describe(key: string, ref: string | null): Promise<ElementInfo | null> {
    return this.#for(key).describe(key, ref);
  }
  uploadTarget(key: string, ref: string): Promise<BrowserUploadTarget> {
    return this.#for(key).uploadTarget(key, ref);
  }
  upload(...args: Parameters<BrowserDriver["upload"]>): ReturnType<BrowserDriver["upload"]> {
    return this.#for(args[0]).upload(...args);
  }
  click(key: string, ref: string): Promise<void> {
    return this.#for(key).click(key, ref);
  }
  type(key: string, ref: string, text: string, submit: boolean, slowly?: SlowTyping): Promise<void> {
    return this.#for(key).type(key, ref, text, submit, slowly);
  }
  select(key: string, ref: string, values: string[]): Promise<void> {
    return this.#for(key).select(key, ref, values);
  }
  scroll(key: string, scroll: BrowserScroll): Promise<void> {
    return this.#for(key).scroll(key, scroll);
  }
  hover(key: string, ref: string): Promise<void> {
    return this.#for(key).hover(key, ref);
  }
  check(key: string, ref: string, checked: boolean): Promise<boolean> {
    return this.#for(key).check(key, ref, checked);
  }
  press(key: string, name: string): Promise<void> {
    return this.#for(key).press(key, name);
  }
  back(key: string): Promise<boolean> {
    return this.#for(key).back(key);
  }
  screenshot(...args: Parameters<BrowserDriver["screenshot"]>): ReturnType<BrowserDriver["screenshot"]> {
    return this.#for(args[0]).screenshot(...args);
  }
  setDialogMode(key: string, mode: "auto" | "ask"): void {
    this.#for(key).setDialogMode(key, mode);
  }
  setTakeover(key: string, info: { active: boolean; reason?: string | null; agent?: string }): void {
    this.#for(key).setTakeover?.(key, info);
  }
  setNavigationGuard(key: string, allow: ((url: URL) => boolean) | null): void {
    this.#for(key).setNavigationGuard(key, allow);
  }
  startScreencast(key: string, onFrame: (jpeg: Uint8Array) => void): Promise<() => Promise<void>> {
    return this.#for(key).startScreencast(key, onFrame);
  }
  input(key: string, message: PointerInput): Promise<void> {
    return this.#for(key).input(key, message);
  }
  navigate(key: string, action: "back" | "forward" | "reload"): Promise<void> {
    return this.#for(key).navigate(key, action);
  }
  setSelectValues(key: string, values: string[]): Promise<void> {
    return this.#for(key).setSelectValues(key, values);
  }
  handleDialog(key: string, accept: boolean, text?: string): Promise<void> {
    return this.#for(key).handleDialog(key, accept, text);
  }
  armDownload(key: string): void {
    this.#for(key).armDownload(key);
  }
  captureDownload(key: string, url: string) {
    return this.#for(key).captureDownload(key, url);
  }
  setDownloadLimitBytes(limit: () => number): void {
    this.#downloadLimit = limit;
    this.#container.setDownloadLimitBytes?.(limit);
    for (const device of this.#devices.values()) device.browser.driver.setDownloadLimitBytes?.(limit);
  }
  elementAt(key: string, x: number, y: number): Promise<{ role: string; name: string } | null> {
    return this.#for(key).elementAt(key, x, y);
  }
  focusedField(key: string): Promise<{ role: string; name: string } | null> {
    return this.#for(key).focusedField(key);
  }

  setGeolocation(key: string, location: BrowserGeolocation | null, origin?: string): Promise<void> {
    return this.#for(key).setGeolocation?.(key, location, origin) ?? Promise.resolve();
  }

  startInspection(key: string, kind: InspectionKind): Promise<() => Promise<void>> {
    return this.#for(key).startInspection(key, kind);
  }

  /** Lets go of every browser with no window open (each driver decides for itself). */
  async release(): Promise<void> {
    await Promise.all([
      this.#container.release(),
      ...[...this.#devices.values()].map((d) => d.browser.driver.release()),
    ]);
  }

  async close(): Promise<void> {
    for (const off of this.#off) off();
    const devices = [...this.#devices.keys()];
    await Promise.all(devices.map((id) => this.#teardown(id)));
    await this.#container.close();
  }

  #for(key: string): BrowserDriver {
    const deviceId = this.#routes.get(key);
    const device = deviceId === undefined ? undefined : this.#devices.get(deviceId);
    return device?.browser.driver ?? this.#container;
  }

  #device(deviceId: string): Device {
    const have = this.#devices.get(deviceId);
    if (have) return have;
    const browser = this.#make(deviceId);
    if (this.#downloadLimit) browser.driver.setDownloadLimitBytes?.(this.#downloadLimit);
    const device: Device = {
      browser,
      off: [
        browser.driver.onEvent((event) => {
          if (this.#routes.get(event.key) !== deviceId) return;
          if (event.type === "closed") this.#routes.delete(event.key);
          this.#emit(event);
        }),
        browser.onDownload((key, download) => {
          if (key === undefined || this.#routes.get(key) !== deviceId) {
            void download.staged?.dispose().catch(() => undefined);
            this.#log.info("browser.device_download_unmatched", { deviceId });
            return;
          }
          for (const l of this.#downloads) l(key, download);
        }),
        browser.onDownloadStart((key, start) => {
          if (key === undefined || this.#routes.get(key) !== deviceId) return;
          for (const l of this.#downloadStarts) l(key, start);
        }),
        browser.onTakeoverContinue((key) => {
          if (this.#routes.get(key) !== deviceId) return;
          this.#emit({ type: "takeoverContinue", key });
        }),
      ],
    };
    this.#devices.set(deviceId, device);
    this.#log.info("browser.device_attached", { deviceId });
    return device;
  }

  #changed(deviceId: string): void {
    if (!this.#devices.has(deviceId)) return;
    const online = this.#links.online(deviceId);
    if (online && this.#links.offers(deviceId)?.browser) return;
    const reason = online ? "withdrawn" : "offline";
    const keys = [...this.#routes].filter(([, d]) => d === deviceId).map(([key]) => key);
    void this.#teardown(deviceId);
    for (const key of keys) {
      this.#routes.delete(key);
      this.#emit({ type: "closed", key, reason });
    }
    this.#log.info("browser.device_detached", { deviceId, reason, windows: keys.length });
  }

  async #teardown(deviceId: string): Promise<void> {
    const device = this.#devices.get(deviceId);
    if (!device) return;
    this.#devices.delete(deviceId);
    for (const off of device.off) off();
    await device.browser.close().catch(() => undefined);
  }

  #emit(event: DriverEvent): void {
    for (const l of this.#listeners) {
      try {
        l(event);
      } catch (error) {
        this.#log.warn("browser.listener_failed", { error: error instanceof Error ? error.name : "error" });
      }
    }
  }
}
