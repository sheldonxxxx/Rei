// A linked device's browser for the routing driver (ADR 0033, spec §4.5): the device's tabs as a TabSource, a fresh
// loopback CDP relay for each connection the driver makes, and the ordinary CDP driver in device mode on top.

import { DeviceTabSource } from "../browser/device-tab-source.ts";
import type { DeviceBrowser } from "../browser/routing-driver.ts";
import type { DeviceLinks } from "../devices/links.ts";
import type { Logger } from "../util/log.ts";
import { CdpBrowserDriver } from "./browser-cdp.ts";
import { DeviceCdpRelay } from "./device-cdp-relay.ts";

export function deviceBrowser(links: DeviceLinks, deviceId: string, log: Logger): DeviceBrowser {
  const source = new DeviceTabSource(links, deviceId);
  let relay: DeviceCdpRelay | undefined;
  const driver = new CdpBrowserDriver({
    device: true,
    closedReason: (targetId) => relay?.closedReason(targetId),
    humanInput: () => links.offers(deviceId)?.browser?.humanInput === true,
    log,
    // A relay serves one connection: the driver reconnecting (after it let go with no window open) gets a new one.
    endpoint: async () => {
      await relay?.close();
      relay = await DeviceCdpRelay.start({ source, log });
      return relay.endpoint;
    },
  });
  return {
    driver,
    onDownload: (listener) =>
      source.onDownload((download) => {
        const targetId = relay?.targetIdOf(download.tabId);
        listener(targetId === undefined ? undefined : driver.keyOfTarget(targetId), download);
      }),
    onDownloadStart: (listener) =>
      source.onDownloadStart((start) => {
        const targetId = relay?.targetIdOf(start.tabId);
        listener(targetId === undefined ? undefined : driver.keyOfTarget(targetId), start);
      }),
    ackDownload: (downloadId, saved) => source.ackDownload(downloadId, saved),
    close: async () => {
      await driver.close().catch(() => undefined);
      await relay?.close();
      source.dispose();
    },
  };
}
