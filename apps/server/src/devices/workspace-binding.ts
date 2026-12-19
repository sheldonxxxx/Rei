// Where a chat works (ADR 0033, ticket 08): Rei's sandbox or a folder a linked device lends. Only the owner sets it,
// through PATCH /api/sessions/:id (and a trigger's PATCH for its runs); no tool can. The binding belongs to the chat's
// conversation tree, so its branches share it; a worker starts with its parent's. A tree's file and command tools are
// built for its binding when it opens, so a change waits for the tree to be idle and closes it.
import type { DeviceWorkspace } from "@rei/protocol";
import type { TreeManager } from "../pi/trees.ts";
import type { ApprovalStore } from "../store/approvals.ts";
import type { AppStore } from "../store/store.ts";
import { badRequest, HttpError } from "../util/errors.ts";
import type { Logger } from "../util/log.ts";
import { type DeviceWorkspaces, type StoredWorkspace, sameWorkspaceFolder } from "./exec-backend.ts";

export interface WorkspaceBindingDeps {
  store: AppStore;
  approvals: ApprovalStore;
  trees: () => TreeManager;
  devices: DeviceWorkspaces;
  log: Logger;
}

const BUSY = "Wait for this chat and its branches to finish, or stop them, before changing where it works.";

export class WorkspaceBinding {
  readonly #d: WorkspaceBindingDeps;
  /** One promise queue per tree, so concurrent bindings settle against the latest committed choice. */
  readonly #queues = new Map<string, Promise<boolean>>();
  constructor(deps: WorkspaceBindingDeps) {
    this.#d = deps;
  }

  /** The stored form of a binding the device offers now, for an agent that may use files and commands; null for the sandbox. */
  check(binding: DeviceWorkspace | null, agentId: string): StoredWorkspace | null {
    if (binding === null) return null;
    if (this.#d.store.agentCapabilities(agentId).sandbox === false)
      throw badRequest(
        "bad_workspace",
        "This agent cannot use files and commands. Turn them on in its settings first.",
      );
    try {
      return this.#d.devices.bind({ deviceId: binding.deviceId, folderKey: binding.folderKey });
    } catch (error) {
      throw badRequest("bad_workspace", error instanceof Error ? error.message : "That folder is not lent now.");
    }
  }

  /** Binds the chat's tree; a no-op when nothing changes. Throws 409 "workspace_busy" while the tree works. */
  async setForTree(treeId: string, stored: StoredWorkspace | null): Promise<boolean> {
    const previous = this.#queues.get(treeId) ?? Promise.resolve(false);
    const run = previous.then(
      () => this.#setNow(treeId, stored),
      () => this.#setNow(treeId, stored),
    );
    this.#queues.set(treeId, run);
    try {
      return await run;
    } finally {
      if (this.#queues.get(treeId) === run) this.#queues.delete(treeId);
    }
  }

  async #setNow(treeId: string, stored: StoredWorkspace | null): Promise<boolean> {
    const { store, approvals, log } = this.#d;
    const before = store.workspaceOfTree(treeId);
    if (sameWorkspaceFolder(before, stored)) return false;
    const sessions = store.treeSessions(treeId);
    if (store.hasWork(treeId) || sessions.some((s) => approvals.pendingForSession(s.id).length > 0))
      throw new HttpError(409, "workspace_busy", BUSY);
    // Close first, then commit the new workspace: watchers react once to a tree that is already closed and will
    // reopen with tools for the new place on its next message.
    if (!(await this.#d.trees().close(treeId))) throw new HttpError(409, "workspace_busy", BUSY);
    store.setTreeWorkspace(treeId, stored);
    log.info("session.workspace_changed", { treeId, device: stored ? "on" : "off" });
    return true;
  }
}
