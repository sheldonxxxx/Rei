// A linked device's browser for the routing driver (ADR 0033, spec §4.5): the device's tabs as a TabSource driven
// directly over per-tab CDP by DirectCdpDriver, without playwright-core or Runtime.enable.

import { DeviceTabSource } from "../browser/device-tab-source.ts";
import type { DeviceBrowser } from "../browser/routing-driver.ts";
import type { DeviceLinks } from "../devices/links.ts";
import type { Logger } from "../util/log.ts";
import { DirectCdpDriver } from "./direct-cdp-driver.ts";

export function deviceBrowser(links: DeviceLinks, deviceId: string, log: Logger): DeviceBrowser {
  const source = new DeviceTabSource(links, deviceId);
  const driver = new DirectCdpDriver({
    source,
    humanInput: () => links.offers(deviceId)?.browser?.humanInput === true,
    log,
  });
  return {
    driver,
    onDownload: (listener) =>
      source.onDownload((download) => {
        listener(driver.keyOfTab(download.tabId), download);
      }),
    onDownloadStart: (listener) =>
      source.onDownloadStart((start) => {
        listener(driver.keyOfTab(start.tabId), start);
      }),
    onTakeoverContinue: (listener) =>
      source.onTakeoverContinue((tabId) => {
        const key = driver.keyOfTab(tabId);
        if (key !== undefined) listener(key);
      }),
    ackDownload: (downloadId, saved) => source.ackDownload(downloadId, saved),
    close: async () => {
      await driver.close().catch(() => undefined);
      source.dispose();
    },
  };
}
