// Agents in the app store: their rows, settings, allow lists and the companion pick. Every change emits
// `agent.upserted` (or `companion.changed`) in the same transaction. Callers reach it as `store.agents`.
import {
  type Agent,
  type AgentCapabilities,
  type AgentCapabilitiesPatch,
  type AgentSettingsPatch,
  type Companion,
  DEFAULT_AGENT_CAPABILITIES,
  resolveAgentCapabilities,
  type SandboxNetworkMode,
  type ThinkingLevel,
} from "@rei/protocol";
import { canonicalProfile } from "../policy/decision.ts";
import { badRequest } from "../util/errors.ts";
import { newId } from "../util/ids.ts";
import { GLOBAL_STREAM } from "./events.ts";
import type { AppStore } from "./store.ts";

interface AgentRow {
  id: string;
  name: string;
  description: string;
  avatar: string;
  model: string | null;
  home_model: string | null;
  thinking_level: ThinkingLevel;
  network_mode: SandboxNetworkMode;
  allowed_connector_ids: string | null;
  allowed_knowledge_page_ids: string | null;
  allowed_space_ids: string | null;
  can_create_triggers_for_other_agents: number;
  capabilities_json: string | null;
  default_profile: string;
  instructions: string;
  home_session_id: string | null;
  created_at: number;
}

const parseCapabilities = (raw: string | null): AgentCapabilitiesPatch | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as AgentCapabilitiesPatch) : null;
  } catch {
    return null;
  }
};

/** `defaultModel`: a row written before the agent's model was set reads as the default model for new agents. */
const toAgent = (r: AgentRow, defaultModel: string): Agent => {
  const capabilities = resolveAgentCapabilities(
    parseCapabilities(r.capabilities_json),
    r.can_create_triggers_for_other_agents === 1,
  );
  return {
    id: r.id,
    name: r.name,
    ...(r.description ? { description: r.description } : {}),
    avatar: r.avatar,
    model: r.model ?? defaultModel,
    homeModel: r.home_model,
    thinkingLevel: r.thinking_level,
    networkMode: r.network_mode,
    allowedConnectorIds: r.allowed_connector_ids === null ? null : JSON.parse(r.allowed_connector_ids),
    allowedKnowledgePageIds: r.allowed_knowledge_page_ids === null ? null : JSON.parse(r.allowed_knowledge_page_ids),
    allowedSpaceIds: r.allowed_space_ids === null ? null : JSON.parse(r.allowed_space_ids),
    canCreateTriggersForOtherAgents: capabilities.triggers === "all",
    capabilities,
    defaultProfile: canonicalProfile(r.default_profile),
    homeSessionId: r.home_session_id ?? "",
  };
};

export class AgentStore {
  readonly app: AppStore;
  /**
   * The model a new agent starts with (models.json `default`). The control plane sets it when it starts and when the
   * setting changes; empty until then.
   */
  defaultModel = "";

  constructor(app: AppStore) {
    this.app = app;
  }

  listAgents(): Agent[] {
    return this.app.db
      .all<AgentRow>("SELECT * FROM agents ORDER BY created_at, id")
      .map((r) => toAgent(r, this.defaultModel));
  }

  getAgentRow(id: string): AgentRow | undefined {
    return this.app.db.get<AgentRow>("SELECT * FROM agents WHERE id = ?", id);
  }

  getAgent(id: string): Agent | undefined {
    const row = this.getAgentRow(id);
    return row ? toAgent(row, this.defaultModel) : undefined;
  }

  defaultAgentId(): string | undefined {
    return this.app.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'default_agent_id'")?.value;
  }

  /** The companion agent (GLOSSARY) and its home chat: the user's pick while that agent exists, else the default agent. */
  companion(): Companion {
    const picked = this.app.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'companion_agent_id'")?.value;
    const agent =
      (picked !== undefined ? this.getAgentRow(picked) : undefined) ?? this.getAgentRow(this.defaultAgentId() ?? "");
    return { agentId: agent?.id ?? "", homeSessionId: agent?.home_session_id ?? "" };
  }

  /** Picks the companion agent and tells every client (`companion.changed`); 400 unknown_agent for no such agent. */
  setCompanionAgent(agentId: string): Companion {
    return this.app.tx(() => {
      if (!this.getAgentRow(agentId)) throw badRequest("unknown_agent", "That agent does not exist.");
      const before = this.companion();
      this.app.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('companion_agent_id', ?)", agentId);
      const companion = this.companion();
      if (before.agentId !== companion.agentId || before.homeSessionId !== companion.homeSessionId)
        this.app.events.append(GLOBAL_STREAM, { type: "companion.changed", companion });
      return companion;
    });
  }

  /** Changes how an agent looks and tells every open PWA; undefined when there is no such agent. */
  setAgentAvatar(agentId: string, avatar: string): Agent | undefined {
    return this.app.tx(() => {
      if (!this.getAgentRow(agentId)) return undefined;
      this.app.db.run("UPDATE agents SET avatar = ? WHERE id = ?", avatar, agentId);
      const agent = this.getAgent(agentId)!;
      this.app.events.append(GLOBAL_STREAM, { type: "agent.upserted", agent });
      return agent;
    });
  }

  /**
   * Sets the default model for new agents and gives it to every agent that has no model yet (rows from before each agent
   * had one). Writes no edit log: nothing the agent used changes.
   */
  setDefaultModel(model: string): void {
    this.defaultModel = model;
    if (!model) return;
    this.app.tx(() => {
      const ids = this.app.db.all<{ id: string }>("SELECT id FROM agents WHERE model IS NULL").map((r) => r.id);
      if (ids.length === 0) return;
      this.app.db.run("UPDATE agents SET model = ? WHERE model IS NULL", model);
      for (const id of ids)
        this.app.events.append(GLOBAL_STREAM, { type: "agent.upserted", agent: this.getAgent(id)! });
    });
  }

  /**
   * The agent Rei comes with is made before any provider is connected, so it starts on Rei's own default, `builtIn`,
   * which nobody chose. Gives it `model` instead, unless its model was ever set: the user picked one then, even if it
   * was the same. Every other agent keeps what it has.
   */
  replaceUnchosenModel(builtIn: string, model: string): void {
    const id = this.defaultAgentId();
    if (id === undefined || model === builtIn) return;
    this.app.tx(() => {
      const chosen = this.app.db.get(
        "SELECT 1 FROM edit_log WHERE target_kind = 'agent' AND target_id = ? AND field = 'model' LIMIT 1",
        id,
      );
      if (chosen) return;
      if (this.app.db.run("UPDATE agents SET model = ? WHERE id = ? AND model = ?", model, id, builtIn).changes === 0)
        return;
      this.app.events.append(GLOBAL_STREAM, { type: "agent.upserted", agent: this.getAgent(id)! });
    });
  }

  agentCanUseConnector(agentId: string, connectorId: string): boolean {
    const agent = this.getAgent(agentId);
    return !!agent && (agent.allowedConnectorIds == null || agent.allowedConnectorIds.includes(connectorId));
  }

  agentCapabilities(agentId: string): AgentCapabilities {
    const row = this.getAgentRow(agentId);
    if (!row) return { ...DEFAULT_AGENT_CAPABILITIES };
    return resolveAgentCapabilities(
      parseCapabilities(row.capabilities_json),
      row.can_create_triggers_for_other_agents === 1,
    );
  }

  agentAllowedKnowledgePageIds(agentId: string): string[] | null {
    const row = this.getAgentRow(agentId);
    if (!row || row.allowed_knowledge_page_ids === null) return null;
    try {
      const parsed = JSON.parse(row.allowed_knowledge_page_ids);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : null;
    } catch {
      return null;
    }
  }

  agentAllowedSpaceIds(agentId: string): string[] | null {
    const row = this.getAgentRow(agentId);
    if (!row || row.allowed_space_ids === null) return null;
    try {
      const parsed = JSON.parse(row.allowed_space_ids);
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : null;
    } catch {
      return null;
    }
  }

  removeSpaceFromAgentAllowLists(spaceId: string): void {
    this.app.tx(() => {
      const rows = this.app.db.all<AgentRow>("SELECT * FROM agents WHERE allowed_space_ids IS NOT NULL");
      for (const row of rows) {
        let ids: string[];
        try {
          const parsed = JSON.parse(row.allowed_space_ids ?? "null");
          if (!Array.isArray(parsed)) continue;
          ids = parsed.filter((id): id is string => typeof id === "string");
        } catch {
          continue;
        }
        if (!ids.includes(spaceId)) continue;
        const next = ids.filter((id) => id !== spaceId);
        this.app.db.run("UPDATE agents SET allowed_space_ids = ? WHERE id = ?", JSON.stringify(next), row.id);
        const agent = this.getAgent(row.id);
        if (agent) this.app.events.append(GLOBAL_STREAM, { type: "agent.upserted", agent });
      }
    });
  }

  /**
   * Changes an agent's name, model or default profile (the caller has checked the values) and writes one edit log row
   * per field that actually changed. A null home model goes back to the agent's model. Undefined when there is no such
   * agent.
   */
  updateAgentSettings(agentId: string, patch: AgentSettingsPatch): Agent | undefined {
    return this.app.tx(() => {
      const row = this.getAgentRow(agentId);
      if (!row) return undefined;
      const now = this.app.clock.now();
      const currentCaps = resolveAgentCapabilities(
        parseCapabilities(row.capabilities_json),
        row.can_create_triggers_for_other_agents === 1,
      );
      const hasCapChange = patch.capabilities !== undefined || patch.canCreateTriggersForOtherAgents !== undefined;
      let nextCaps = currentCaps;
      if (hasCapChange) {
        nextCaps = resolveAgentCapabilities(
          {
            ...currentCaps,
            ...(patch.capabilities ?? {}),
            ...(patch.capabilities?.triggers === undefined && patch.canCreateTriggersForOtherAgents !== undefined
              ? {
                  triggers: patch.canCreateTriggersForOtherAgents
                    ? "all"
                    : currentCaps.triggers === "all"
                      ? "own"
                      : currentCaps.triggers,
                }
              : {}),
          },
          false,
        );
      }
      const nextCapsJson = hasCapChange ? JSON.stringify(nextCaps) : undefined;
      const nextLegacyTrigger = hasCapChange ? Number(nextCaps.triggers === "all") : undefined;
      const fields: [string, string, string | number | null, string | number | null | undefined][] = [
        ["name", "name", row.name, patch.name],
        ["description", "description", row.description, patch.description],
        [
          "allowedConnectorIds",
          "allowed_connector_ids",
          row.allowed_connector_ids,
          patch.allowedConnectorIds === undefined
            ? undefined
            : patch.allowedConnectorIds === null
              ? null
              : JSON.stringify(patch.allowedConnectorIds),
        ],
        [
          "allowedKnowledgePageIds",
          "allowed_knowledge_page_ids",
          row.allowed_knowledge_page_ids,
          patch.allowedKnowledgePageIds === undefined
            ? undefined
            : patch.allowedKnowledgePageIds === null
              ? null
              : JSON.stringify(patch.allowedKnowledgePageIds),
        ],
        [
          "allowedSpaceIds",
          "allowed_space_ids",
          row.allowed_space_ids,
          patch.allowedSpaceIds === undefined
            ? undefined
            : patch.allowedSpaceIds === null
              ? null
              : JSON.stringify(patch.allowedSpaceIds),
        ],
        ["model", "model", row.model, patch.model],
        ["homeModel", "home_model", row.home_model, patch.homeModel],
        ["thinkingLevel", "thinking_level", row.thinking_level, patch.thinkingLevel],
        ["networkMode", "network_mode", row.network_mode, patch.networkMode],
        [
          "canCreateTriggersForOtherAgents",
          "can_create_triggers_for_other_agents",
          row.can_create_triggers_for_other_agents,
          nextLegacyTrigger,
        ],
        [
          "capabilities",
          "capabilities_json",
          row.capabilities_json,
          nextCapsJson === undefined || nextCapsJson === JSON.stringify(currentCaps) ? undefined : nextCapsJson,
        ],
        [
          "defaultProfile",
          "default_profile",
          row.default_profile,
          patch.defaultProfile === undefined ? undefined : canonicalProfile(patch.defaultProfile),
        ],
        ["instructions", "instructions", row.instructions, patch.instructions],
      ];
      for (const [field, column, before, after] of fields) {
        if (after === undefined || after === before) continue;
        this.app.db.run(`UPDATE agents SET ${column} = ? WHERE id = ?`, after, agentId);
        this.app.db.run(
          "INSERT INTO edit_log (id, at, author, target_kind, target_id, field, before_text, after_text) VALUES (?, ?, 'user', 'agent', ?, ?, ?, ?)",
          newId("edt", now),
          now,
          agentId,
          field,
          before === null ? null : String(before),
          after === null ? null : String(after),
        );
        // The home chat carries the agent's name as its title.
        if (field === "name" && row.home_session_id) {
          this.app.db.run(
            "UPDATE sessions SET title = ? WHERE id = ? AND origin = 'home' AND title = ?",
            after,
            row.home_session_id,
            before,
          );
          this.app.emitSession(row.home_session_id);
        }
      }
      const agent = this.getAgent(agentId)!;
      this.app.events.append(GLOBAL_STREAM, { type: "agent.upserted", agent });
      return agent;
    });
  }
}
