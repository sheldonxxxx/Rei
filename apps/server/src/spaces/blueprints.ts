// Space Starter Blueprints (Issue 13): built-in templates plus dynamic discovery from Skills
// carrying a `space-blueprint.json` (and optional `canvas.html`) file.

import type { A2uiComponent, SpaceBlueprintSummary, SpaceViewKind, SurfaceDataModel } from "@rei/protocol";
import type { SkillStore } from "../skills/store.ts";

export interface SpaceBlueprintDefinition {
  summary: SpaceBlueprintSummary;
  components?: A2uiComponent[];
  canvasHtml?: string;
  fallback?: string;
  dataModel: SurfaceDataModel;
}

interface SkillBlueprintManifest {
  name?: unknown;
  description?: unknown;
  viewKind?: unknown;
  tags?: unknown;
  components?: unknown;
  canvasFile?: unknown;
  canvasHtml?: unknown;
  fallback?: unknown;
  dataModel?: unknown;
}

const BUDGET_CALCULATOR_HTML = `<div class="budget-app">
  <header class="budget-head">
    <div>
      <h2>Budget Planner</h2>
      <p class="muted" id="budget-rev">Syncing…</p>
    </div>
    <button type="button" class="btn-secondary" id="suggest-btn">Suggest savings</button>
  </header>
  <section class="controls">
    <label>People <input id="travelers" type="number" min="1" max="50" /></label>
    <label>Target total <input id="budget" type="number" min="0" step="50" /></label>
  </section>
  <section class="stats">
    <div class="stat"><span class="label">Planned</span><strong id="total-amt">—</strong></div>
    <div class="stat"><span class="label">Per person</span><strong id="per-person">—</strong></div>
    <div class="stat"><span class="label">Remaining</span><strong id="remaining">—</strong></div>
  </section>
  <form class="add-row" id="add-form">
    <input id="new-label" placeholder="Line item (e.g. Tickets)" required />
    <input id="new-amt" type="number" min="1" step="1" placeholder="Amount" required />
    <button type="submit" class="btn-primary">Add</button>
  </form>
  <ul class="expense-list" id="expense-list"></ul>
</div>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  .budget-app { display: grid; gap: 16px; max-width: 780px; margin: 0 auto; padding: 12px 8px; color: var(--foreground); font-family: inherit; }
  .budget-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
  .budget-head h2 { margin: 0; font-size: 18px; }
  .muted { margin: 2px 0 0; font-size: 12px; color: var(--muted-foreground); }
  .controls, .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .controls label, .stat { display: grid; gap: 4px; min-width: 0; padding: 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--card); font-size: 12px; color: var(--muted-foreground); }
  .controls input, .add-row input { width: 100%; min-width: 0; box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--foreground); font-size: 14px; }
  .stat strong { font-size: 20px; color: var(--foreground); }
  .add-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .add-row input { flex: 1 1 140px; }
  .btn-primary, .btn-secondary { height: 34px; padding: 0 12px; border-radius: 6px; font-size: 13px; cursor: pointer; }
  .btn-primary { border: 1px solid transparent; background: var(--primary); color: var(--primary-foreground); }
  .btn-secondary { border: 1px solid var(--border); background: var(--card); color: var(--foreground); }
  .expense-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .expense-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--card); font-size: 14px; }
  .expense-remove { border: none; background: transparent; color: var(--muted-foreground); cursor: pointer; font-size: 12px; }
</style>
<script>
  const rei = window.rei;
  const revEl = document.getElementById("budget-rev");
  const travelersEl = document.getElementById("travelers");
  const budgetEl = document.getElementById("budget");
  const listEl = document.getElementById("expense-list");
  let current = {};

  function render(data, rev) {
    current = data || {};
    const travelers = Math.max(1, Number(current.travelers || 1));
    const budget = Number(current.budgetUsd || 0);
    const expenses = Array.isArray(current.expenses) ? current.expenses : [];
    const total = expenses.reduce((sum, item) => sum + Number(item.usd || 0), 0);
    const remaining = budget - total;
    if (document.activeElement !== travelersEl) travelersEl.value = String(travelers);
    if (document.activeElement !== budgetEl) budgetEl.value = String(budget);
    document.getElementById("total-amt").textContent = "$" + total.toLocaleString();
    document.getElementById("per-person").textContent = "$" + Math.round(total / travelers).toLocaleString();
    document.getElementById("remaining").textContent = (remaining >= 0 ? "$" : "-$") + Math.abs(remaining).toLocaleString();
    revEl.textContent = "Revision " + (rev ?? 1) + " · " + travelers + " people";
    listEl.innerHTML = "";
    expenses.forEach((item, idx) => {
      const li = document.createElement("li");
      li.className = "expense-row";
      const label = document.createElement("span");
      label.textContent = (item.label || "Item") + " — $" + Number(item.usd || 0).toLocaleString();
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "expense-remove";
      rm.textContent = "Remove";
      rm.addEventListener("click", () => rei.mutate("remove", "/expenses/" + idx));
      li.append(label, rm);
      listEl.appendChild(li);
    });
  }

  rei.onData((data, rev) => render(data, rev));
  rei.getData().then((data) => render(data, undefined)).catch(() => {});

  travelersEl.addEventListener("change", () => rei.mutate("set", "/travelers", Math.max(1, Number(travelersEl.value || 1))));
  budgetEl.addEventListener("change", () => rei.mutate("set", "/budgetUsd", Math.max(0, Number(budgetEl.value || 0))));
  document.getElementById("add-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const label = document.getElementById("new-label").value.trim();
    const usd = Number(document.getElementById("new-amt").value || 0);
    if (!label || !(usd > 0)) return;
    rei.mutate("append", "/expenses", { id: "item_" + Date.now(), label, usd });
    document.getElementById("new-label").value = "";
    document.getElementById("new-amt").value = "";
  });
  document.getElementById("suggest-btn").addEventListener("click", () => {
    rei.action("suggest_savings", { travelers: current.travelers, budgetUsd: current.budgetUsd });
  });
</script>`;

const BUILTIN_BLUEPRINTS: SpaceBlueprintDefinition[] = [
  {
    summary: {
      id: "builtin:trip-planner",
      source: "builtin",
      name: "Trip Planner",
      description: "Overview, itinerary summary, bookings checklist, and one-click rain backup planning.",
      viewKind: "a2ui",
      tags: ["travel", "planning"],
    },
    components: [
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "Overview", child: "overview" },
          { title: "Checklist", child: "checklist" },
        ],
      },
      { id: "overview", component: "Column", children: ["summary", "rainBtn"] },
      { id: "summary", component: "Markdown", text: { "@path": "/summary" } },
      { id: "rainBtn", component: "Button", child: "rainLabel", action: { event: { name: "plan_rain_backup" } } },
      { id: "rainLabel", component: "Text", text: "Suggest rainy-day alternatives" },
      { id: "checklist", component: "Column", children: ["flightsBox", "hotelBox", "noteInput", "saveNoteBtn"] },
      { id: "flightsBox", component: "CheckBox", label: "Book flights", value: { "@path": "/bookedFlights" } },
      { id: "hotelBox", component: "CheckBox", label: "Reserve lodging", value: { "@path": "/bookedHotel" } },
      { id: "noteInput", component: "TextField", label: "Trip note", value: { "@path": "/draftNote" } },
      {
        id: "saveNoteBtn",
        component: "Button",
        child: "saveNoteLabel",
        action: {
          event: {
            name: "rei:mutate",
            context: { op: "set", path: "/summary", value: { "@path": "/draftNote" }, clearPath: "/draftNote" },
          },
        },
      },
      { id: "saveNoteLabel", component: "Text", text: "Update overview" },
    ],
    dataModel: {
      summary: "Outline destinations, dates, and must-see spots here.",
      bookedFlights: false,
      bookedHotel: false,
      draftNote: "",
    },
  },
  {
    summary: {
      id: "builtin:project-board",
      source: "builtin",
      name: "Project Tracker",
      description: "Interactive task checklist and sprint notes synced directly to the data model.",
      viewKind: "a2ui",
      tags: ["project", "tasks"],
    },
    components: [
      { id: "root", component: "Column", children: ["intro", "milestoneA", "milestoneB", "newFocus", "saveFocus"] },
      { id: "intro", component: "Text", text: { "@path": "/focus" }, variant: "h3" },
      {
        id: "milestoneA",
        component: "CheckBox",
        label: "Finalize scope & milestones",
        value: { "@path": "/scopeDone" },
      },
      {
        id: "milestoneB",
        component: "CheckBox",
        label: "Review blockers with agent",
        value: { "@path": "/reviewDone" },
      },
      { id: "newFocus", component: "TextField", label: "Current sprint focus", value: { "@path": "/draftFocus" } },
      {
        id: "saveFocus",
        component: "Button",
        child: "saveFocusLabel",
        action: {
          event: {
            name: "rei:mutate",
            context: { op: "set", path: "/focus", value: { "@path": "/draftFocus" }, clearPath: "/draftFocus" },
          },
        },
      },
      { id: "saveFocusLabel", component: "Text", text: "Set focus" },
    ],
    dataModel: {
      focus: "Next up: kick off milestone planning",
      scopeDone: false,
      reviewDone: false,
      draftFocus: "",
    },
  },
  {
    summary: {
      id: "builtin:budget-calculator",
      source: "builtin",
      name: "Budget Calculator (Canvas)",
      description: "Interactive live split & expense calculator running inside a sandboxed HTML/CSS/JS Canvas.",
      viewKind: "canvas",
      tags: ["finance", "calculator"],
    },
    canvasHtml: BUDGET_CALCULATOR_HTML,
    fallback: "Interactive Budget Calculator: people, target total, planned expenses, and per-person split.",
    dataModel: {
      travelers: 2,
      budgetUsd: 2400,
      expenses: [
        { id: "flights", label: "Flights", usd: 960 },
        { id: "lodging", label: "Lodging", usd: 740 },
      ],
    },
  },
];

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim().slice(0, 40))
    .slice(0, 20);
}

function loadSkillBlueprints(skills?: SkillStore): SpaceBlueprintDefinition[] {
  if (!skills) return [];
  const out: SpaceBlueprintDefinition[] = [];
  for (const summary of skills.list()) {
    if (summary.builtIn) continue;
    const detail = skills.get(summary.id);
    if (!detail) continue;
    const manifestFile = detail.files.find(
      (f) => f.encoding === "text" && (f.path === "space-blueprint.json" || f.path.endsWith("/space-blueprint.json")),
    );
    if (!manifestFile) continue;
    try {
      const parsed = JSON.parse(manifestFile.content) as SkillBlueprintManifest;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const viewKind: SpaceViewKind = parsed.viewKind === "canvas" ? "canvas" : "a2ui";
      const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : summary.name;
      const description =
        typeof parsed.description === "string" && parsed.description.trim()
          ? parsed.description.trim()
          : summary.description || "Skill Space blueprint";
      const dataModel =
        parsed.dataModel && typeof parsed.dataModel === "object" && !Array.isArray(parsed.dataModel)
          ? (parsed.dataModel as SurfaceDataModel)
          : {};
      const tags = sanitizeTags(parsed.tags);

      if (viewKind === "canvas") {
        const canvasFileName =
          typeof parsed.canvasFile === "string" && parsed.canvasFile.trim() ? parsed.canvasFile.trim() : "canvas.html";
        const canvasFile = detail.files.find(
          (f) => f.encoding === "text" && (f.path === canvasFileName || f.path.endsWith(`/${canvasFileName}`)),
        );
        const canvasHtml =
          typeof parsed.canvasHtml === "string" && parsed.canvasHtml.trim() ? parsed.canvasHtml : canvasFile?.content;
        if (!canvasHtml) continue;
        out.push({
          summary: {
            id: `skill:${summary.id}`,
            source: "skill",
            skillId: summary.id,
            name,
            description,
            viewKind: "canvas",
            tags,
          },
          canvasHtml,
          ...(typeof parsed.fallback === "string" ? { fallback: parsed.fallback } : {}),
          dataModel,
        });
      } else {
        if (!Array.isArray(parsed.components) || parsed.components.length === 0) continue;
        out.push({
          summary: {
            id: `skill:${summary.id}`,
            source: "skill",
            skillId: summary.id,
            name,
            description,
            viewKind: "a2ui",
            tags,
          },
          components: parsed.components as A2uiComponent[],
          dataModel,
        });
      }
    } catch {
      // Ignore malformed skill blueprint files so one bad skill cannot break Space creation.
    }
  }
  return out;
}

export function listBlueprints(skills?: SkillStore): SpaceBlueprintSummary[] {
  return [...BUILTIN_BLUEPRINTS, ...loadSkillBlueprints(skills)].map((b) => b.summary);
}

export function resolveBlueprint(id: string, skills?: SkillStore): SpaceBlueprintDefinition | undefined {
  return [...BUILTIN_BLUEPRINTS, ...loadSkillBlueprints(skills)].find((b) => b.summary.id === id);
}
