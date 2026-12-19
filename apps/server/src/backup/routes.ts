import {
  backupPasswordRoute,
  backupRepositoryRoute,
  backupSettingsRoute,
  forgetBackupRepositoryRoute,
  runBackupRoute,
  updateBackupSettingsRoute,
} from "@rei/protocol";
import type { Hono } from "hono";
import type { AppDeps } from "../http/app.ts";
import { type ContractOptions, mountRoute } from "../http/contract.ts";
import { notFound } from "../util/errors.ts";
import type { BackupService } from "./service.ts";

/** The backup settings and runs (docs/storage.md#backup-and-recovery). */
export function backupRoutes(app: Hono, deps: AppDeps, contract: ContractOptions) {
  const backups = (): BackupService => {
    if (!deps.backup) throw notFound("Backups are not available.");
    return deps.backup;
  };
  mountRoute(app, backupSettingsRoute, contract, () => backups().settings());
  mountRoute(app, updateBackupSettingsRoute, contract, (_c, { body }) => backups().update(body));
  mountRoute(app, backupPasswordRoute, contract, async () => ({ password: await backups().generatePassword() }));
  mountRoute(app, backupRepositoryRoute, contract, (_c, { body }) => backups().setRepository(body));
  mountRoute(app, forgetBackupRepositoryRoute, contract, () => backups().forgetRepository());
  mountRoute(app, runBackupRoute, contract, async () => {
    await backups().start("manual");
    return backups().settings();
  });
}
