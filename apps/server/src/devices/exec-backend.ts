// A chat's workspace on a linked device (ADR 0033, ticket 08): the folder the owner chose, reached through a pi-env
// daemon the device runs on a byte stream of its link. `env` runs in the device's sandbox, `env-outside` without it.
// One pi-env Connection per device and channel, opened on first use (it starts again after a lost stream) and closed
// when the device goes offline or stops lending folders.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Connection, isConnectionLost, RemoteExecutionEnv, type RemoteInfo } from "@earendil-works/pi-env";
import type { DeviceOffers, DeviceWorkspace } from "@rei/protocol";
import type { DeviceLinks } from "./links.ts";

export type WorkspaceOffer = NonNullable<DeviceOffers["workspace"]>;
export type WorkspaceFolder = WorkspaceOffer["folders"][number];
export type EnvChannel = "env" | "env-outside";

/** What the server keeps for a chat bound to a device folder: the binding and what it showed when it was chosen. */
export interface StoredWorkspace extends DeviceWorkspace {
  folderName: string;
  deviceLabel: string;
  /** The folder's path on the device: the working directory, even while the device is offline. */
  path: string;
}

/** The device and folder a binding names, as the device offers them now; or why there is none. */
export type ResolvedWorkspace =
  { ok: true; label: string; offer: WorkspaceOffer; folder: WorkspaceFolder } | { ok: false; reason: string };

export const offlineText = (w: Pick<StoredWorkspace, "folderName" | "deviceLabel">): string =>
  `${w.deviceLabel} is offline; this chat works in ${w.folderName} on ${w.deviceLabel}. Nothing runs in Rei's sandbox instead: tell the user and end your turn.`;
export const notLentText = (w: Pick<StoredWorkspace, "folderName" | "deviceLabel">): string =>
  `${w.deviceLabel} no longer lends ${w.folderName}; this chat works in that folder. Nothing runs in Rei's sandbox instead: tell the user and end your turn.`;
export const sameWorkspaceFolder = (
  a: StoredWorkspace | undefined | null,
  b: StoredWorkspace | undefined | null,
): boolean => (a ?? null) === (b ?? null) || (!!a && !!b && a.deviceId === b.deviceId && a.folderKey === b.folderKey);
export const workspaceNoticeText = (workspace: StoredWorkspace | undefined | null): string =>
  workspace
    ? `This chat now works in ${workspace.folderName} on ${workspace.deviceLabel}.`
    : "This chat now works in Rei's sandbox.";

export class DeviceWorkspaces {
  readonly #links: DeviceLinks;
  readonly #connections = new Map<string, Connection>();
  readonly #unsubscribe: () => void;

  constructor(links: DeviceLinks) {
    this.#links = links;
    this.#unsubscribe = links.onChange((deviceId) => {
      if (!links.online(deviceId) || !links.offers(deviceId)?.workspace) this.#drop(deviceId);
    });
  }

  /** The folder a binding names, if its device is online and lends it now. */
  resolve(binding: DeviceWorkspace, stored?: Pick<StoredWorkspace, "folderName" | "deviceLabel">): ResolvedWorkspace {
    const label = this.#links.list().find((l) => l.deviceId === binding.deviceId)?.label;
    if (!this.#links.online(binding.deviceId) || label === undefined)
      return { ok: false, reason: stored ? offlineText(stored) : "That device is offline." };
    const offer = this.#links.offers(binding.deviceId)?.workspace;
    const folder = offer?.folders.find((f) => f.key === binding.folderKey);
    if (!offer || !folder)
      return { ok: false, reason: stored ? notLentText(stored) : "That device does not lend that folder now." };
    return { ok: true, label, offer, folder };
  }

  /** The stored form of a binding the device offers now; throws the reason when it does not. */
  bind(binding: DeviceWorkspace): StoredWorkspace {
    const found = this.resolve(binding);
    if (!found.ok) throw new Error(found.reason);
    return { ...binding, folderName: found.folder.name, deviceLabel: found.label, path: found.folder.path };
  }

  /** The environment in the folder. Cheap and without I/O: nothing is opened until a call uses it. */
  env(stored: StoredWorkspace, channel: EnvChannel = "env"): RemoteExecutionEnv {
    return new RemoteExecutionEnv({
      connection: this.#connection(stored.deviceId, channel),
      id: `pi-env:device:${stored.deviceId}:${channel}`,
      cwd: stored.path,
    });
  }

  /** Before a call: the device is online, lends the folder, and the folder answers. Throws text for the model. */
  async ready(stored: StoredWorkspace, channel: EnvChannel = "env"): Promise<ResolvedWorkspace & { ok: true }> {
    const found = this.resolve(stored, stored);
    if (!found.ok) throw new Error(found.reason);
    const env = this.env({ ...stored, path: found.folder.path }, channel);
    let info: Awaited<ReturnType<RemoteExecutionEnv["fileInfo"]>>;
    try {
      info = await env.fileInfo(found.folder.path, BACKGROUND_CONTEXT);
      // The device ends a sandbox that has been idle for a while, and may have done so while this was on its way. This
      // only reads, so ask once more, which starts a new one.
      if (!info.ok && isConnectionLost(info.error.cause))
        info = await env.fileInfo(found.folder.path, BACKGROUND_CONTEXT);
    } catch {
      throw new Error(`${found.label} did not answer; try again in a moment.`);
    }
    if (!info.ok || info.value.kind !== "directory")
      throw new Error(`${found.folder.name} on ${found.label} cannot be opened (${found.folder.path}).`);
    return found;
  }

  /** What the daemon reports about the device (its temp folder, home). */
  info(deviceId: string): Promise<RemoteInfo> {
    return this.#connection(deviceId, "env").info();
  }

  close(): void {
    this.#unsubscribe();
    for (const id of new Set([...this.#connections.keys()].map((k) => k.split("\n")[0]!))) this.#drop(id);
  }

  #connection(deviceId: string, channel: EnvChannel): Connection {
    const key = `${deviceId}\n${channel}`;
    let connection = this.#connections.get(key);
    if (!connection) {
      connection = new Connection({
        transport: async (token, events, signal) => {
          const stream = await this.#links.openStream(deviceId, channel, { token }, { signal });
          stream.onData((bytes) => events.data(bytes));
          stream.onEnd((reason) => events.end(reason));
          return { write: (bytes) => stream.write(bytes), close: () => stream.close() };
        },
      });
      this.#connections.set(key, connection);
    }
    return connection;
  }

  #drop(deviceId: string): void {
    for (const channel of ["env", "env-outside"] as const) {
      const key = `${deviceId}\n${channel}`;
      const connection = this.#connections.get(key);
      this.#connections.delete(key);
      if (connection) void connection.close().catch(() => undefined);
    }
  }
}
