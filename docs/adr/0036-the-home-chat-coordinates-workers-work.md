# The home chat coordinates; workers work

Status: accepted (2026-12-21).

The home chat was meant to coordinate: talk with the owner, hand work to workers and retell their reports. It also had every tool an ordinary chat has, so a model that preferred to do a task itself did, and the home chat stayed busy for the whole task. The owner could not keep talking to it while it worked, which is the point of having workers. A delegation router (a second, quick model call before each home turn that suggested delegating) nudged the model but did not stop it, and added a model call to every turn.

## Decisions

- **The home chat has no tools for doing work.** Its conversation drops the sandbox, web, browser, images, media, connector, code mode, plugin and skill extensions and the Knowledge, Library and Space writers. It keeps memory, Knowledge and Library reading, past chats, surfaces (to show what workers feed), the trigger tools and the session tools. `search_capabilities` there offers only the triggers group. Everything else goes to `start_session` at once, with a self-contained brief.
- **Worker delegation cannot be turned off.** An agent's Workers setting is `own` or `all`; a stored `off` becomes `own` (migration 2). A home chat with no workers and no tools could do nothing.
- **The delegation router is removed**, with its setting and its trace step. With no work tools in home there is nothing left to route; old `delegation.routing` steps read as model calls.
- **Each agent has its own model, and may give its home chat another.** The fast and standard tiers are removed. `models.json` holds the default model for new agents, the model-call deadlines and per-model limits; an older file reads as its standard entry. Every agent has a model (older rows get the default at start), and an optional Home chat model (migration 3) lets the front desk run on a quicker model than the work. Chat titles default to the default model for new agents.
- **Briefs carry what the owner gave.** Files attached to the message that started the work, and skills picked on it, go to a worker using the same agent. `start_session` takes `context: "recent"` to follow the brief with the home chat's latest messages verbatim.
- **What a worker needs from the owner shows in home.** A worker's approval or takeover request already appears as a card in its home chat, with no model run, and shows the decision once made; this is kept as the "needs you" notice.

## Considered and not done

- **A time-boxed home turn** that hands work off after a few seconds. It keeps home fast only on average and leaves the model deciding mid-task what to give up.
- **Keeping the router with stricter wording.** A suggestion the model may ignore is not a boundary, and it costs a model call per turn.
- **Removing the connectors only.** The web, code mode and the browser would still let home do the work.

## Consequences

- Protocol version 3: `delegation` loses `off`, `Agent.model` is always set, `Agent.homeModel` is new, and the model settings are `{ default, deadlines, capabilities }`. Clients older than this are refused until rebuilt.
- A task in home now always costs a worker, even a small lookup. Live worker cards and a direct relay of short results are the follow-up.
