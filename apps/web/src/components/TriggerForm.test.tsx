import type { Trigger } from "@rei/protocol";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import type { Api } from "../api/client.ts";
import { trigger } from "../test/fixtures.ts";
import { TriggerForm } from "./TriggerForm.tsx";

const allowed = (tool: string): Trigger["allow"][number] => ({ tool, label: tool, actionClass: "write_external" });
const first = trigger({ allow: [allowed("mail"), allowed("notes")] });

function setup(start: Trigger = first) {
  const updateTrigger = vi.fn().mockResolvedValue({ trigger: start });
  const api = { updateTrigger, getSkills: vi.fn().mockResolvedValue({ skills: [] }) } as unknown as Api;
  const el = (t: Trigger) => <TriggerForm api={api} trigger={t} onSaved={() => {}} />;
  const view = render(el(start));
  return { updateTrigger, change: (over: Partial<Trigger>) => view.rerender(el({ ...start, ...over })) };
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const save = () => fireEvent.submit(screen.getByRole("form", { name: "Settings" }));

it("saves only the edited field when another one changed meanwhile", async () => {
  const { updateTrigger, change } = setup();
  type("Prompt", "My new prompt");
  change({ name: "Renamed by the agent", latenessMinutes: 45, allow: [...first.allow, allowed("calendar")] });
  expect(value("Name")).toBe("Renamed by the agent");
  expect(value("Prompt")).toBe("My new prompt");
  expect(screen.getByText("calendar")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toMatch(/changed somewhere else/);
  save();
  await waitFor(() =>
    expect(updateTrigger).toHaveBeenCalledWith("trg1", { action: { kind: "prompt", prompt: "My new prompt" } }),
  );
});

it("removes only the allowed tools taken off here", async () => {
  const { updateTrigger, change } = setup();
  fireEvent.click(screen.getByRole("button", { name: "Remove mail" }));
  change({ allow: [...first.allow, allowed("calendar")] });
  save();
  await waitFor(() =>
    expect(updateTrigger).toHaveBeenCalledWith("trg1", { allow: [{ tool: "notes" }, { tool: "calendar" }] }),
  );
});

it("keeps an edited action whole when its kind changed elsewhere", () => {
  const { change } = setup();
  type("Prompt", "My new prompt");
  change({ action: { kind: "notify", message: "Stand up" } });
  expect(value("Action")).toBe("prompt");
  expect(value("Prompt")).toBe("My new prompt");
});

it("follows the trigger while nothing is edited, without a word about it", () => {
  const { change } = setup();
  change({ name: "Renamed by the agent" });
  expect(value("Name")).toBe("Renamed by the agent");
  expect(screen.queryByText(/changed somewhere else/)).toBeNull();
});

it("offers the target Space once", () => {
  setup();
  expect(screen.getAllByLabelText("Target Space (optional)")).toHaveLength(1);
});
