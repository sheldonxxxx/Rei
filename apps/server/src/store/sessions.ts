// Sessions in the app store: the reads behind the chat list and an open chat, and the simple per-session settings
// (title, pin, profile, taint). Every change emits `session.upserted` through `AppStore.emitSession`. Callers reach it
// as `store.sessions`.
import type { ProfileInput, Session, SessionOrigin, SessionStatus, TaintLabel, Takeover } from "@rei/protocol";
import { canonicalProfile } from "../policy/decision.ts";
import { fromBase64Url, fromUtf8, toBase64Url, utf8 } from "../util/encoding.ts";
import { badRequest, notFound } from "../util/errors.ts";
import type { AppStore, SessionRow } from "./store.ts";
import { type TakeoverRow, toTakeover } from "./takeovers.ts";
import { workspaceView } from "./workspace.ts";

const rowToSession = (r: SessionRow, takeover: Takeover | null = null): Session => ({
  id: r.id,
  agentId: r.agent_id,
  origin: r.origin as SessionOrigin,
  pinned: r.pinned === 1,
  title: r.title,
  status: r.status as SessionStatus,
  preview: r.preview,
  parentSessionId: r.parent_session_id,
  forkedFrom:
    r.forked_from_session_id && r.forked_from_message_id
      ? {
          sessionId: r.forked_from_session_id,
          messageId: r.forked_from_message_id,
          ...(r.forked_from_step_id ? { stepId: r.forked_from_step_id } : {}),
          ...(r.forked_from_edited === 1 ? { edited: true } : {}),
          ...(r.forked_from_edited === 1 && r.forked_from_retried === 1 ? { retried: true } : {}),
        }
      : null,
  depth: r.depth,
  profile: canonicalProfile(r.profile),
  taint: JSON.parse(r.taint) as TaintLabel[],
  pendingApprovals: r.pending_approvals,
  unread: r.unread,
  browser:
    r.browser_url === null
      ? null
      : {
          url: r.browser_url,
          title: r.browser_title ?? "",
          takeover,
          ...(r.browser_device ? { device: r.browser_device } : {}),
        },
  ...workspaceView(r.workspace),
  ...(r.origin === "trigger" ? { triggerId: r.trigger_id } : {}),
  ...(r.origin === "trigger" && r.hide_in_list === 1 ? { hideInList: true } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class SessionStore {
  readonly app: AppStore;

  constructor(app: AppStore) {
    this.app = app;
  }

  listSessions(): Session[] {
    const open = new Map<string, Takeover>();
    for (const t of this.app.db.all<TakeoverRow>(
      "SELECT * FROM takeovers WHERE status IN ('pending', 'active') ORDER BY seq",
    ))
      open.set(t.session_id, toTakeover(t));
    return this.app.db
      .all<SessionRow>("SELECT * FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC, id DESC")
      .map((r) => rowToSession(r, open.get(r.id) ?? null));
  }

  /** Small global seed; sidebar history is fetched in pages. */
  sessionSeed(): Session[] {
    const rows = this.app.db.all<SessionRow>(`SELECT * FROM sessions WHERE deleted_at IS NULL AND (
      origin = 'home' OR status = 'waiting_for_user' OR id IN (
        SELECT id FROM sessions WHERE deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 6
      )) ORDER BY updated_at DESC, id DESC`);
    return rows.map((r) => this.toSession(r));
  }

  /** Keyset page over the visible sessions. The cursor is the UTF-8 JSON boundary in unpadded base64url (Web APIs only, so it survives a Workers build); a cursor that will not decode is a client error, not a crash. */
  sessionPage(
    agentId: string | undefined,
    before: string | undefined,
    limit = 30,
    options: { triggers?: boolean } = {},
  ): { sessions: Session[]; nextCursor: string | null } {
    let boundary: { updatedAt: number; id: string } | undefined;
    if (before) {
      try {
        boundary = JSON.parse(fromUtf8(fromBase64Url(before)));
        if (!boundary || !Number.isSafeInteger(boundary.updatedAt) || typeof boundary.id !== "string")
          throw new Error();
      } catch {
        throw badRequest("bad_cursor", "Invalid session cursor");
      }
    }
    const rows = this.app.db.all<SessionRow>(
      `SELECT * FROM sessions WHERE deleted_at IS NULL
      AND origin != 'home' AND id NOT IN (SELECT home_session_id FROM agents WHERE home_session_id IS NOT NULL)
      AND (hide_in_list = 0 OR ${options.triggers ? "1" : "status IN ('failed', 'waiting_for_user') OR EXISTS (SELECT 1 FROM takeovers WHERE session_id = sessions.id AND status = 'pending')"})
      ${agentId ? "AND agent_id = ?" : ""}
      ${boundary ? "AND (updated_at < ? OR (updated_at = ? AND id < ?))" : ""}
      ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ...[
        ...(agentId ? [agentId] : []),
        ...(boundary ? [boundary.updatedAt, boundary.updatedAt, boundary.id] : []),
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      sessions: page.map((r) => this.toSession(r)),
      nextCursor:
        rows.length > limit && last
          ? toBase64Url(utf8(JSON.stringify({ updatedAt: last.updated_at, id: last.id })))
          : null,
    };
  }

  /** Metadata needed by an open chat, including all descendants branched from it. */
  relatedSessions(id: string): Session[] {
    const row = this.getSessionRow(id);
    if (!row) throw notFound("That session does not exist.");
    return this.app.db
      .all<SessionRow>(
        `WITH RECURSIVE branches(id) AS (
      SELECT id FROM sessions WHERE id = ? AND deleted_at IS NULL
      UNION SELECT s.id FROM sessions s JOIN branches b ON s.forked_from_session_id = b.id WHERE s.deleted_at IS NULL
    ) SELECT * FROM sessions WHERE deleted_at IS NULL AND (
      id IN (SELECT id FROM branches) OR parent_session_id = ? OR id = ? OR id = ?
    ) ORDER BY updated_at DESC, id DESC`,
        id,
        id,
        row.parent_session_id,
        row.forked_from_session_id,
      )
      .map((r) => this.toSession(r));
  }

  /** Live sessions that show a browser window (the service clears the stale ones at start). */
  sessionsWithBrowser(): string[] {
    return this.app.db
      .all<{ id: string }>("SELECT id FROM sessions WHERE browser_url IS NOT NULL AND deleted_at IS NULL")
      .map((r) => r.id);
  }

  /** The session as the PWA sees it: its browser window carries the pending or active takeover. */
  toSession(r: SessionRow): Session {
    if (r.browser_url === null) return rowToSession(r);
    const t = this.app.db.get<TakeoverRow>(
      "SELECT * FROM takeovers WHERE session_id = ? AND status IN ('pending', 'active') ORDER BY seq DESC LIMIT 1",
      r.id,
    );
    return rowToSession(r, t ? toTakeover(t) : null);
  }

  getSessionRow(id: string): SessionRow | undefined {
    return this.app.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ? AND deleted_at IS NULL", id);
  }

  getSession(id: string): Session | undefined {
    const row = this.getSessionRow(id);
    return row ? this.toSession(row) : undefined;
  }

  /** A session row including deleted (hidden) ones. */
  getSessionRowAny(id: string): SessionRow | undefined {
    return this.app.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
  }

  /** The sessions of a tree, oldest first. */
  treeSessions(treeId: string, includeDeleted = false): SessionRow[] {
    return this.app.db.all<SessionRow>(
      `SELECT * FROM sessions WHERE tree_id = ?${includeDeleted ? "" : " AND deleted_at IS NULL"} ORDER BY created_at, id`,
      treeId,
    );
  }

  /** The live session that owns a Pi conversation of a tree (conversation ids are only unique within one tree file). */
  sessionByConversation(treeId: string, conversationId: string): SessionRow | undefined {
    return this.app.db.get<SessionRow>(
      "SELECT * FROM sessions WHERE tree_id = ? AND pi_conversation_id = ? AND deleted_at IS NULL",
      treeId,
      conversationId,
    );
  }

  /** Sessions a session spawned (live ones), oldest first. */
  childrenOf(sessionId: string): SessionRow[] {
    return this.app.db.all<SessionRow>(
      "SELECT * FROM sessions WHERE parent_session_id = ? AND deleted_at IS NULL ORDER BY created_at, id",
      sessionId,
    );
  }

  /** The live sessions branched (directly or through other forks) from a session. */
  forkDescendants(sessionId: string): SessionRow[] {
    const out: SessionRow[] = [];
    const queue = [sessionId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const row of this.app.db.all<SessionRow>(
        "SELECT * FROM sessions WHERE forked_from_session_id = ? AND deleted_at IS NULL",
        id,
      )) {
        out.push(row);
        queue.push(row.id);
      }
    }
    return out;
  }

  /** Adds labels to a session's taint (labels never come off). Returns true when something was added. */
  addTaint(sessionId: string, labels: readonly TaintLabel[]): boolean {
    return this.app.tx(() => {
      const row = this.getSessionRow(sessionId);
      if (!row) return false;
      const have = JSON.parse(row.taint) as TaintLabel[];
      const next = [...new Set([...have, ...labels])].sort() as TaintLabel[];
      if (next.length === have.length) return false;
      this.app.db.run("UPDATE sessions SET taint = ? WHERE id = ?", JSON.stringify(next), sessionId);
      this.app.emitSession(sessionId);
      return true;
    });
  }

  setProfile(sessionId: string, profile: ProfileInput): void {
    this.app.tx(() => {
      this.app.db.run("UPDATE sessions SET profile = ? WHERE id = ?", canonicalProfile(profile), sessionId);
      this.app.emitSession(sessionId);
    });
  }

  setSessionTitle(sessionId: string, title: string): void {
    this.app.tx(() => {
      const changed =
        this.app.db.run(
          "UPDATE sessions SET title = ? WHERE id = ? AND deleted_at IS NULL AND title != ?",
          title,
          sessionId,
          title,
        ).changes > 0;
      if (changed) this.app.emitSession(sessionId);
    });
  }

  setSessionPinned(sessionId: string, pinned: boolean): void {
    this.app.tx(() => {
      const changed =
        this.app.db.run(
          "UPDATE sessions SET pinned = ? WHERE id = ? AND deleted_at IS NULL AND pinned != ?",
          pinned ? 1 : 0,
          sessionId,
          pinned ? 1 : 0,
        ).changes > 0;
      if (changed) this.app.emitSession(sessionId);
    });
  }
}
