// Surface scenarios for the faux model (`REI_MODEL_MODE=faux`), so surfaces can be worked on and tested end to end
// without a real model. Each is a `show_surface` call as a model would make it:
//   /demo ui        one surface with every data component (table, chart, map, timeline, gallery, links, progress, checklist)
//   /demo form      a three-step form with field checks, submitted once
//   /demo ui bad    an invalid call (a table row with a key that is no column), then the repaired call
//   /demo live      in a home chat: starts a worker, then shows a progress surface fed by it

export const DEMO_TRIP = {
  title: "Kyoto trip",
  components: [
    { id: "root", component: "Column", children: ["intro", "tabs"] },
    {
      id: "intro",
      component: "Text",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: A2UI formatString interpolation, not a JS template.
      text: { "@call": "formatString", args: { value: "Plan for ${/city}, ${/dates}." } },
    },
    {
      id: "tabs",
      component: "Tabs",
      tabs: [
        { title: "Prices", child: "pricesCol" },
        { title: "Plan", child: "planCol" },
        { title: "More", child: "moreCol" },
      ],
    },
    { id: "pricesCol", component: "Column", children: ["prices", "chart", "expenses"] },
    {
      id: "prices",
      component: "Table",
      title: "Hotels",
      columns: [
        { key: "name", label: "Hotel" },
        { key: "area", label: "Area" },
        { key: "price", label: "Per night (JPY)", align: "end" },
      ],
      rows: { "@path": "/hotels" },
      caption: "Prices checked today.",
      sortable: true,
      filterable: true,
      pageSize: 5,
    },
    {
      id: "chart",
      component: "Chart",
      variant: "line",
      title: "Temperature",
      labels: ["Mon", "Tue", "Wed", "Thu", "Fri"],
      series: [
        { name: "High", values: [18, 19, 17, 16, 18] },
        { name: "Low", values: [9, 10, 8, 7, 9] },
      ],
      unit: "°C",
    },
    {
      id: "expenses",
      component: "Chart",
      variant: "pie",
      title: "Trip budget",
      labels: ["Hotel", "Travel", "Food"],
      series: [{ name: "Budget", values: [18000, 12000, 6000] }],
      unit: "JPY",
    },
    { id: "planCol", component: "Column", children: ["timeline", "map"] },
    {
      id: "timeline",
      component: "Timeline",
      title: "Itinerary",
      items: [
        { date: "2026-11-20", time: "09:40", title: "Shinkansen to Kyoto", kind: "train", location: "Tokyo Station" },
        { date: "2026-11-20", time: "13:00", title: "Lunch at Nishiki Market", kind: "meal" },
        {
          date: "2026-11-21",
          time: "08:00",
          title: "Fushimi Inari",
          kind: "activity",
          detail: "Go early to avoid crowds.",
        },
      ],
    },
    {
      id: "map",
      component: "Map",
      title: "Places",
      places: [
        { name: "Fushimi Inari", lat: 34.9671, lon: 135.7727 },
        { name: "Kiyomizu-dera", lat: 34.9949, lon: 135.785 },
      ],
    },
    { id: "moreCol", component: "Column", children: ["links", "progress", "checklist", "ok"] },
    {
      id: "links",
      component: "Links",
      title: "Sources",
      links: [{ url: "https://example.com/kyoto", title: "Kyoto in autumn", site: "example.com" }],
    },
    { id: "progress", component: "Progress", label: "Booking", value: 40, status: "running" },
    {
      id: "checklist",
      component: "Steps",
      variant: "checklist",
      title: "To do",
      items: [
        { title: "Book hotel", status: "done" },
        { title: "Buy rail pass", status: "running" },
        { title: "Reserve dinner", status: "pending" },
      ],
    },
    {
      id: "ok",
      component: "Button",
      child: "okLabel",
      variant: "primary",
      action: { event: { name: "looks_good", context: { city: { "@path": "/city" } } } },
    },
    { id: "okLabel", component: "Text", text: "Looks good" },
  ],
  data: {
    city: "Kyoto",
    dates: "20–22 November",
    hotels: [
      { name: "Gion Inn", area: "Gion", price: 18000 },
      { name: "River House", area: "Pontocho", price: 24000 },
      { name: "Station Stay", area: "Kyoto Station", price: 12000 },
      { name: "Temple View", area: "Higashiyama", price: 21000 },
      { name: "Bamboo Lodge", area: "Arashiyama", price: 16000 },
      { name: "Market Rooms", area: "Nishiki", price: 14000 },
    ],
  },
};

export const DEMO_FORM = {
  title: "Trip details",
  components: [
    {
      id: "root",
      component: "Steps",
      variant: "form",
      title: "Trip details",
      steps: [
        { title: "Who", child: "who" },
        { title: "When", child: "when" },
        { title: "Extras", child: "extras" },
      ],
      submitLabel: "Send",
      action: {
        event: {
          name: "submit_trip",
          context: {
            email: { "@path": "/email" },
            travellers: { "@path": "/travellers" },
            date: { "@path": "/date" },
            rooms: { "@path": "/rooms" },
            breakfast: { "@path": "/breakfast" },
          },
        },
      },
    },
    { id: "who", component: "Column", children: ["email", "travellers"] },
    {
      id: "email",
      component: "TextField",
      label: "Email",
      value: { "@path": "/email" },
      "@checks": [
        { condition: { "@call": "required", args: { value: { "@path": "/email" } } }, message: "Email is required." },
        { condition: { "@call": "email", args: { value: { "@path": "/email" } } }, message: "Enter a valid email." },
      ],
    },
    {
      id: "travellers",
      component: "TextField",
      label: "Travellers",
      variant: "number",
      value: { "@path": "/travellers" },
      "@checks": [
        {
          condition: { "@call": "numeric", args: { value: { "@path": "/travellers" }, min: 1, max: 9 } },
          message: "From 1 to 9 travellers.",
        },
      ],
    },
    { id: "when", component: "Column", children: ["date"] },
    {
      id: "date",
      component: "DateTimeInput",
      label: "Arrival",
      enableDate: true,
      value: { "@path": "/date" },
      "@checks": [
        { condition: { "@call": "required", args: { value: { "@path": "/date" } } }, message: "Pick a date." },
      ],
    },
    { id: "extras", component: "Column", children: ["rooms", "breakfast"] },
    {
      id: "rooms",
      component: "ChoicePicker",
      label: "Room",
      variant: "mutuallyExclusive",
      options: [
        { label: "Single", value: "single" },
        { label: "Double", value: "double" },
        { label: "Twin", value: "twin" },
      ],
      value: { "@path": "/rooms" },
    },
    { id: "breakfast", component: "CheckBox", label: "Breakfast", value: { "@path": "/breakfast" } },
  ],
  data: { email: "", travellers: "2", date: "", rooms: ["double"], breakfast: false },
};

const BAD_TABLE = {
  title: "Prices",
  components: [
    {
      id: "root",
      component: "Table",
      columns: [{ key: "city", label: "City" }],
      rows: [{ city: "Tokyo" }, { city: "Osaka", price: 3 }],
    },
  ],
};

const FIXED_TABLE = {
  title: "Prices",
  components: [
    {
      id: "root",
      component: "Table",
      columns: [
        { key: "city", label: "City" },
        { key: "price", label: "Price", align: "end" },
      ],
      rows: [{ city: "Tokyo" }, { city: "Osaka", price: 3 }],
    },
  ],
};

/** The progress surface `/demo live` binds to a worker: Rei's feed writes /status, /steps, /percent and /summary. */
export const liveSurface = (session: string) => ({
  title: "Research progress",
  components: [
    { id: "root", component: "Column", children: ["bar", "steps", "summary"] },
    {
      id: "bar",
      component: "Progress",
      label: "Research",
      value: { "@path": "/percent" },
      status: { "@path": "/status" },
    },
    { id: "steps", component: "Steps", variant: "checklist", items: { "@path": "/steps" } },
    { id: "summary", component: "Text", text: { "@path": "/summary" } },
  ],
  data: { status: "waiting", steps: [], summary: "" },
  feed: { session },
});

export const DEMO_SPACE = {
  title: "Kyoto Spring Trip",
  description: "Itinerary, checklist, and notes",
  tags: ["travel"],
  pinned: true,
  components: [
    {
      id: "root",
      component: "Tabs",
      tabs: [
        { title: "Overview", child: "overview" },
        { title: "Checklist", child: "checklist" },
      ],
    },
    { id: "overview", component: "Column", children: ["summary", "replanBtn"] },
    { id: "summary", component: "Text", text: { "@path": "/summary" } },
    { id: "replanBtn", component: "Button", child: "replanLabel", action: { event: { name: "replan_rain" } } },
    { id: "replanLabel", component: "Text", text: "Suggest rainy-day plan" },
    { id: "checklist", component: "Column", children: ["bookedBox", "newItem", "addBtn"] },
    {
      id: "bookedBox",
      component: "CheckBox",
      label: "Book flights",
      value: { "@path": "/booked" },
    },
    { id: "newItem", component: "TextField", label: "Note", value: { "@path": "/note" } },
    {
      id: "addBtn",
      component: "Button",
      child: "addLabel",
      action: {
        event: {
          name: "rei:mutate",
          context: { op: "set", path: "/summary", value: { "@path": "/note" }, clearPath: "/note" },
        },
      },
    },
    { id: "addLabel", component: "Text", text: "Save note" },
  ],
  dataModel: { summary: "April 10–18 in Kyoto", booked: false, note: "" },
};

export const DEMO_CANVAS = {
  title: "Trip Budget Calculator",
  description: "Interactive budget split & currency planner",
  tags: ["travel", "finance"],
  pinned: true,
  viewKind: "canvas",
  fallback: "Trip Budget Calculator: Total budget, travelers, flights, hotel, daily spend, and per-person breakdown.",
  dataModel: {
    currency: "JPY",
    ratePerUsd: 150,
    travelers: 2,
    days: 7,
    budgetUsd: 3200,
    expenses: [
      { id: "flights", label: "Flights", usd: 1400 },
      { id: "lodging", label: "Lodging", usd: 980 },
      { id: "food", label: "Food & Transit", usd: 520 },
    ],
  },
  canvasHtml: `<div class="budget-app">
  <header class="budget-head">
    <div>
      <h2>Trip Budget Calculator</h2>
      <p class="muted" id="budget-rev">Syncing…</p>
    </div>
    <button type="button" class="btn-secondary" id="suggest-btn">Optimize budget</button>
  </header>
  <section class="controls">
    <label>Travelers <input id="travelers" type="number" min="1" max="20" /></label>
    <label>Days <input id="days" type="number" min="1" max="60" /></label>
    <label>Target budget (USD) <input id="budget" type="number" min="100" step="50" /></label>
  </section>
  <section class="stats">
    <div class="stat"><span class="label">Total Planned</span><strong id="total-usd">—</strong></div>
    <div class="stat"><span class="label">Per Person</span><strong id="per-person">—</strong></div>
    <div class="stat"><span class="label">Remaining</span><strong id="remaining">—</strong></div>
  </section>
  <form class="add-row" id="add-form">
    <input id="new-label" placeholder="Expense item (e.g. JR Pass)" required />
    <input id="new-usd" type="number" min="1" placeholder="USD" required />
    <button type="submit" class="btn-primary">Add</button>
  </form>
  <ul class="expense-list" id="expense-list"></ul>
</div>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  .budget-app { display: grid; gap: 16px; max-width: 780px; margin: 0 auto; padding: 16px; color: var(--fg); font-family: inherit; }
  .budget-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
  .budget-head h2 { margin: 0; font-size: 18px; }
  .muted { margin: 2px 0 0; font-size: 12px; color: var(--fg-muted); }
  .controls, .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .controls label, .stat { display: grid; gap: 4px; min-width: 0; padding: 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-elevated); font-size: 12px; color: var(--fg-muted); }
  .controls input, .add-row input { width: 100%; min-width: 0; box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg); font-size: 14px; }
  .stat strong { font-size: 20px; color: var(--fg); }
  .add-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .add-row input { flex: 1 1 140px; }
  .btn-primary, .btn-secondary { height: 34px; padding: 0 12px; border-radius: 6px; font-size: 13px; cursor: pointer; }
  .btn-primary { border: 1px solid transparent; background: var(--accent); color: var(--accent-fg); }
  .btn-secondary { border: 1px solid var(--border); background: var(--surface); color: var(--fg); }
  .expense-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .expense-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); font-size: 14px; }
  .expense-remove { border: none; background: transparent; color: var(--fg-muted); cursor: pointer; font-size: 12px; }
</style>
<script>
  const rei = window.rei;
  const revEl = document.getElementById("budget-rev");
  const travelersEl = document.getElementById("travelers");
  const daysEl = document.getElementById("days");
  const budgetEl = document.getElementById("budget");
  const listEl = document.getElementById("expense-list");
  let current = {};

  function render(data, rev) {
    current = data || {};
    const travelers = Math.max(1, Number(current.travelers || 1));
    const days = Math.max(1, Number(current.days || 1));
    const budget = Number(current.budgetUsd || 0);
    const expenses = Array.isArray(current.expenses) ? current.expenses : [];
    const total = expenses.reduce((sum, item) => sum + Number(item.usd || 0), 0);
    const remaining = budget - total;
    if (document.activeElement !== travelersEl) travelersEl.value = String(travelers);
    if (document.activeElement !== daysEl) daysEl.value = String(days);
    if (document.activeElement !== budgetEl) budgetEl.value = String(budget);
    document.getElementById("total-usd").textContent = "$" + total.toLocaleString();
    document.getElementById("per-person").textContent = "$" + Math.round(total / travelers).toLocaleString();
    document.getElementById("remaining").textContent = (remaining >= 0 ? "$" : "-$") + Math.abs(remaining).toLocaleString();
    revEl.textContent = "Revision " + (rev ?? 1) + " · " + days + " days · " + travelers + " travelers";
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
  daysEl.addEventListener("change", () => rei.mutate("set", "/days", Math.max(1, Number(daysEl.value || 1))));
  budgetEl.addEventListener("change", () => rei.mutate("set", "/budgetUsd", Math.max(0, Number(budgetEl.value || 0))));
  document.getElementById("add-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const label = document.getElementById("new-label").value.trim();
    const usd = Number(document.getElementById("new-usd").value || 0);
    if (!label || !(usd > 0)) return;
    rei.mutate("append", "/expenses", { id: "item_" + Date.now(), label, usd });
    document.getElementById("new-label").value = "";
    document.getElementById("new-usd").value = "";
  });
  document.getElementById("suggest-btn").addEventListener("click", () => {
    rei.action("optimize_budget", { travelers: current.travelers, budgetUsd: current.budgetUsd });
  });
</script>`,
};

/** The show_surface and space calls behind `/demo ui`, `/demo form`, `/demo ui bad`, `/demo space`, and `/demo canvas`. */
export function surfaceDirectives(prompt: string): { name: string; args: Record<string, unknown> }[] {
  if (/\/demo ui bad\b/.test(prompt))
    return [
      { name: "show_surface", args: BAD_TABLE },
      { name: "show_surface", args: FIXED_TABLE },
    ];
  if (/\/demo ui\b/.test(prompt)) return [{ name: "show_surface", args: DEMO_TRIP }];
  if (/\/demo form\b/.test(prompt)) return [{ name: "show_surface", args: DEMO_FORM }];
  if (/\/demo canvas\b/.test(prompt)) return [{ name: "space_create", args: DEMO_CANVAS }];
  if (/\/demo space bad\b/.test(prompt))
    return [
      {
        name: "space_create",
        args: { title: "Bad space", components: [{ id: "wrong", component: "Text", text: "x" }] },
      },
      { name: "space_create", args: DEMO_SPACE },
    ];
  if (/\/demo space\b/.test(prompt)) return [{ name: "space_create", args: DEMO_SPACE }];
  return [];
}
