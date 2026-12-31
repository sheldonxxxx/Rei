import type { A2uiComponent, Surface, SurfaceActionRequest } from "@rei/protocol";
import { SURFACE_CATALOG_ID } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { SurfaceContext, type SurfaceContextValue } from "./context.tsx";
import { SurfaceView } from "./SurfaceView.tsx";

function surface(revision: number, components: A2uiComponent[], dataModel: Record<string, unknown>): Surface {
  return {
    surfaceId: "s1",
    sessionId: "ses_1",
    runId: "run_1",
    revision,
    state: "idle",
    title: "Form",
    fallback: "Plain text of the form",
    protocolVersion: "1.0",
    message: {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: SURFACE_CATALOG_ID, components, dataModel },
    },
    updatedAt: revision,
  };
}

function draw(first: Surface, context: SurfaceContextValue = { sendAction: async () => {} }) {
  const tree = (s: Surface) => (
    <SurfaceContext.Provider value={context}>
      <SurfaceView surface={s} />
    </SurfaceContext.Provider>
  );
  const view = render(tree(first));
  return (next: Surface) => view.rerender(tree(next));
}

const field = (id: string, label: string, path: string, rest: object = {}): A2uiComponent => ({
  id,
  component: "TextField",
  label,
  value: { "@path": path },
  ...rest,
});
const required = (path: string, message: string) => ({
  "@checks": [{ condition: { "@call": "required", args: { value: { "@path": path } } }, message }],
});
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });

describe("SurfaceView", () => {
  const form: A2uiComponent[] = [
    { id: "root", component: "Column", children: ["price", "name", "note"] },
    { id: "price", component: "Text", text: { "@path": "/price" } },
    field("name", "Name", "/name"),
    field("note", "Note", "/note"),
  ];

  it("keeps typed text when a new revision changes something else, and takes a value that changed itself", () => {
    const update = draw(surface(1, form, { price: "$1", name: "", note: "old" }));
    type("Name", "Sam");
    type("Note", "mine");
    update(surface(2, form, { price: "$2", name: "", note: "old" }));
    expect(screen.getByText("$2")).toBeTruthy();
    expect([input("Name").value, input("Note").value]).toEqual(["Sam", "mine"]);

    update(surface(3, form, { price: "$2", name: "", note: "from the agent" }));
    expect([input("Name").value, input("Note").value]).toEqual(["Sam", "from the agent"]);

    // The field is now for something else, then for the name again: what was typed for the old one is over.
    const moved = form.map((c) => (c.id === "name" ? field("name", "Name", "/other") : c));
    update(surface(4, moved, { price: "$2", name: "", note: "" }));
    expect(input("Name").value).toBe("");
    update(surface(5, form, { price: "$2", name: "", note: "" }));
    expect(input("Name").value).toBe("");
  });

  it("does not move typed text to another row when the list changes", () => {
    const rows: A2uiComponent[] = [
      { id: "root", component: "Column", children: { componentId: "row", path: "/rows" } },
      { ...field("row", "", "qty"), label: { "@path": "name" } },
    ];
    const tea = { id: "t", name: "Tea", qty: "" };
    const milk = { id: "m", name: "Milk", qty: "" };
    const update = draw(surface(1, rows, { rows: [tea] }));
    type("Tea", "3");
    update(surface(2, rows, { rows: [{ ...tea, price: 2 }, milk] }));
    expect([input("Tea").value, input("Milk").value]).toEqual(["3", ""]);
    update(surface(3, rows, { rows: [milk, tea] }));
    expect([input("Milk").value, input("Tea").value]).toEqual(["", ""]);
  });

  it("lets the next revision clear what a button sent, unless sending failed", async () => {
    const add: A2uiComponent[] = [
      { id: "root", component: "Column", children: ["draft", "other", "add"] },
      field("draft", "Draft", "/draft"),
      field("other", "Other", "/other"),
      {
        id: "add",
        component: "Button",
        child: "lbl",
        action: { event: { name: "add", context: { text: { "@path": "/draft" } } } },
      },
      { id: "lbl", component: "Text", text: "Add" },
    ];
    const sendAction = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const update = draw(surface(1, add, { draft: "", other: "" }), { sendAction });
    type("Draft", "Buy tea");
    type("Other", "unsent");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    });
    update(surface(2, add, { draft: "", other: "" }));
    expect(input("Draft").value).toBe("Buy tea");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
    });
    expect(sendAction).toHaveBeenCalledTimes(2);
    update(surface(3, add, { draft: "", other: "" }));
    expect([input("Draft").value, input("Other").value]).toEqual(["", "unsent"]);
  });

  it("sends a form with a required field per list item, and points at the empty row", async () => {
    const order: A2uiComponent[] = [
      {
        id: "root",
        component: "Steps",
        steps: [{ title: "Quantities", child: "rows" }],
        submitLabel: "Order",
        action: { event: { name: "order", context: { items: { "@path": "/items" } } } },
      },
      { id: "rows", component: "Column", children: { componentId: "qty", path: "/items" } },
      { ...field("qty", "", "qty", required("qty", "Enter a quantity")), label: { "@path": "name" } },
    ];
    const sendAction = vi.fn(async (_surface: Surface, _request: SurfaceActionRequest) => {});
    const items = [
      { name: "Tea", qty: "" },
      { name: "Milk", qty: "" },
    ];
    draw(surface(1, order, { items }), { sendAction });
    type("Tea", "2");
    fireEvent.click(screen.getByRole("button", { name: "Order" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter a quantity");
    await waitFor(() => expect(document.activeElement).toBe(input("Milk")));
    expect(sendAction).not.toHaveBeenCalled();

    type("Milk", "1");
    fireEvent.click(screen.getByRole("button", { name: "Order" }));
    await waitFor(() => expect(sendAction).toHaveBeenCalledTimes(1));
    expect(sendAction.mock.calls[0]?.[1].action.action.context).toEqual({
      items: [
        { name: "Tea", qty: "2" },
        { name: "Milk", qty: "1" },
      ],
    });
  });

  it("stays on a step that exists when a revision takes steps away", () => {
    const steps = (n: number): A2uiComponent[] => [
      {
        id: "root",
        component: "Steps",
        steps: Array.from({ length: n }, (_, i) => ({ title: `Step ${i + 1}`, child: `t${i + 1}` })),
        action: { event: { name: "go" } },
      },
      ...[1, 2, 3].map((i) => ({ id: `t${i}`, component: "Text", text: `Body ${i}` })),
    ];
    const update = draw(surface(1, steps(3), {}));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Body 3")).toBeTruthy();
    update(surface(2, steps(1), {}));
    expect(screen.getByText("Body 1")).toBeTruthy();
    expect(screen.queryByText("Plain text of the form")).toBeNull();
  });

  it("draws a surface again once a revision repairs it", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = [{ id: "root", component: "Table", columns: [null], rows: [null] }] as unknown as A2uiComponent[];
      const update = draw(surface(1, broken, {}));
      expect(screen.getByText("Plain text of the form")).toBeTruthy();
      update(surface(2, [{ id: "root", component: "Text", text: "Repaired" }], {}));
      expect(screen.getByText("Repaired")).toBeTruthy();
    } finally {
      logged.mockRestore();
    }
  });
});
