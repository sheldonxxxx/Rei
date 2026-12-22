import { storageSettingsRoute, updateStorageSettingsRoute } from "@rei/protocol";
import type { Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";

/** Settings > Storage (docs/storage.md#what-takes-space). */
export function storageRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  mountRoute(app, storageSettingsRoute, contract, () => deps.storageUsage.settings());
  mountRoute(app, updateStorageSettingsRoute, contract, (_c, { body }) => deps.storageUsage.update(body));
}
