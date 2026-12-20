import {
  deviceNotificationsRoute,
  legacyPresenceRoute,
  notificationsRoute,
  presenceRoute,
  pushKeyRoute,
  pushSubscribeRoute,
  pushUnsubscribeRoute,
  registerChannelRoute,
  removeChannelRoute,
  testNotificationsRoute,
  updateDeviceNotificationsRoute,
  updatePreviewRoute,
} from "@rei/protocol";
import type { Context, Hono } from "hono";
import type { DeviceRecord } from "../auth/service.ts";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { appOrigin } from "../http/origin.ts";
import { badRequest, notFound } from "../util/errors.ts";
import type { NotificationService } from "./service.ts";

const param = (c: Context, name: string): string => c.req.param(name) ?? "";

/** Notifications: Web Push keys and channels, device presence and per-device settings (docs/adr/0009). */
export function notificationRoutes(
  app: Hono,
  deps: AppDeps,
  contract: ContractOptions,
  currentDevice: (c: Context) => DeviceRecord,
) {
  const notifications = (): NotificationService => {
    if (!deps.notifications) throw notFound("Notifications are not available.");
    return deps.notifications;
  };
  mountRoute(app, pushKeyRoute, contract, async () => ({ publicKey: await notifications().vapidKey() }));
  /** Deprecated (docs/adr/0009): POST /api/devices/current/channels registers a Web Push channel. */
  mountRoute(app, pushSubscribeRoute, contract, (c, { body }) => {
    const label = body.label.replace(/\s+/g, " ").trim().slice(0, 60);
    if (label === "") throw badRequest("bad_request", "Give the device a label.");
    const { endpoint, keys } = body.subscription;
    notifications().subscribe(
      { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
      label,
      appOrigin(c),
      currentDevice(c).id,
    );
    return undefined;
  });
  mountRoute(app, registerChannelRoute, contract, (c, { body }) => {
    const device = currentDevice(c);
    return { channel: notifications().registerChannel(device.id, device.label, body, appOrigin(c)) };
  });
  mountRoute(app, removeChannelRoute, contract, (c) => {
    notifications().removeChannel(currentDevice(c).id, param(c, "channelId") ?? "");
    return { ok: true };
  });
  mountRoute(app, presenceRoute, contract, (c, { body }) => {
    notifications().presence(currentDevice(c).id, body.visible, body.idleMs ?? 0);
    return { ok: true };
  });
  mountRoute(app, pushUnsubscribeRoute, contract, (_c, { body }) => {
    notifications().unsubscribe(body.endpoint);
    return undefined;
  });
  /** Deprecated (docs/adr/0009): POST /api/devices/current/presence reports idle time too. */
  mountRoute(app, legacyPresenceRoute, contract, (c, { body }) => {
    notifications().presence(currentDevice(c).id, body.visible);
    return undefined;
  });
  mountRoute(app, notificationsRoute, contract, (c) => notifications().state(appOrigin(c)));
  mountRoute(app, deviceNotificationsRoute, contract, (c) => notifications().deviceSettings(currentDevice(c).id));
  mountRoute(app, updateDeviceNotificationsRoute, contract, (c, { body }) =>
    notifications().updateDeviceSettings(currentDevice(c).id, body),
  );
  mountRoute(app, updatePreviewRoute, contract, (c, { body }) =>
    notifications().setPreview(body.preview, appOrigin(c)),
  );
  mountRoute(app, testNotificationsRoute, contract, async () => {
    await notifications().test();
    return undefined;
  });
}
