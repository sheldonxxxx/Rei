// Enter and Escape while an input method (Chinese, Japanese, Korean) has a word open belong to the input method: they
// confirm the word or close its candidate list. No field may act on them. Chrome and Firefox report these keys with
// `isComposing`; Safari ends the composition first and only the key code (229) tells the confirming Enter apart.
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/test/render.tsx";
import type { Api } from "../api/client.ts";
import { message } from "../test/fixtures.ts";
import { PageDialog } from "./BrowserDialogs.tsx";
import { InlineEditTitle } from "./InlineEditTitle.tsx";
import { KnowledgeTags } from "./KnowledgeTags.tsx";
import { MessageItem } from "./MessageItem.tsx";
import { TagInput } from "./primitives/tag-input.tsx";
import { SearchField } from "./SearchField.tsx";
import { SpacesPage } from "./SpacesPage.tsx";

const CASES = [
  ["Chrome and Firefox", { isComposing: true, keyCode: 229 }],
  ["Safari", { isComposing: false, keyCode: 229 }],
] as const;

function Tags({ onPageTags }: { onPageTags: (tags: string[]) => void }) {
  const [value, setValue] = useState<string[]>([]);
  return (
    <>
      <label htmlFor="t">Tags</label>
      <TagInput id="t" value={value} onChange={setValue} />
      <KnowledgeTags tags={[]} suggestions={[]} onChange={onPageTags} />
    </>
  );
}

describe.each(CASES)("keys of an open input method word (%s)", (_browser, ime) => {
  /** What the browser reports: the word being composed, then the key that confirms or cancels it. */
  const compose = (field: HTMLElement, value: string, key: "Enter" | "Escape") => {
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value } });
    if (!ime.isComposing) fireEvent.compositionEnd(field);
    fireEvent.keyDown(field, { key, ...ime });
    if (ime.isComposing) fireEvent.compositionEnd(field);
  };

  it("a title being renamed stays open", () => {
    const onSave = vi.fn();
    render(<InlineEditTitle value="旅行" label="Space title" onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "旅行" }));
    const field = screen.getByRole("textbox", { name: "Space title" }) as HTMLInputElement;
    compose(field, "京都", "Enter");
    compose(field, "京都旅行", "Escape");
    expect(onSave).not.toHaveBeenCalled();
    expect(field.isConnected).toBe(true);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSave).toHaveBeenCalledWith("京都旅行");
  });

  it("a tag is added only by its own Enter", () => {
    const onChange = vi.fn();
    render(<Tags onPageTags={onChange} />);
    const field = document.querySelector<HTMLInputElement>("#t")!;
    compose(field, "たび", "Enter");
    expect(field.value).toBe("たび");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("");
    expect(screen.getByText("たび")).toBeTruthy();

    const page = screen.getByPlaceholderText("Add a tag") as HTMLInputElement;
    compose(page, "旅", "Enter");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(page, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith(["旅"]);
  });

  it("a search keeps what was typed", () => {
    const onEscape = vi.fn();
    const onChange = vi.fn();
    render(<SearchField label="Search" value="東" onChange={onChange} onEscape={onEscape} />);
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search" }), { key: "Escape", ...ime });
    expect(onChange).not.toHaveBeenCalled();
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("an edited message keeps its changes", () => {
    const mine = message({ id: "u1", role: "user", status: "complete", text: "找酒店", editable: true });
    render(
      <ul>
        <MessageItem message={mine} onEdit={vi.fn()} />
      </ul>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    compose(screen.getByLabelText("Edit your message"), "找便宜的酒店", "Escape");
    expect((screen.getByLabelText("Edit your message") as HTMLTextAreaElement).value).toBe("找便宜的酒店");
    fireEvent.keyDown(screen.getByLabelText("Edit your message"), { key: "Escape" });
    expect(screen.queryByLabelText("Edit your message")).toBeNull();
  });

  it("a web page's prompt is answered only by its own Enter", () => {
    const onAnswer = vi.fn();
    render(
      <PageDialog
        dialog={{ type: "dialog", kind: "prompt", message: "名字？", defaultPrompt: null }}
        onAnswer={onAnswer}
      />,
    );
    const field = screen.getByLabelText("Your answer");
    compose(field, "王", "Enter");
    compose(field, "王小明", "Escape");
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onAnswer).toHaveBeenCalledWith(true, "王小明");
  });

  it("a new Space is created once, by its own Enter", async () => {
    let finish!: (error: Error) => void;
    const createSpace = vi.fn(() => new Promise((_, reject) => (finish = reject)));
    render(
      <SpacesPage
        api={
          {
            listSpaces: vi.fn().mockResolvedValue({ spaces: [], trashedCount: 0 }),
            spaceTags: vi.fn().mockResolvedValue({ tags: [] }),
            createSpace,
          } as unknown as Api
        }
        spaceId={null}
        rev={0}
        changedSpaceId={null}
        agents={[]}
        defaultAgentId="a1"
        onUnauthorized={() => {}}
        onNavigateSession={() => {}}
        onBack={() => {}}
      />,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "New Space" }))[0]!);
    const title = within(await screen.findByRole("dialog")).getByLabelText("Title");
    compose(title, "旅行計畫", "Enter");
    expect(createSpace).not.toHaveBeenCalled();
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.keyDown(title, { key: "Enter" });
    expect(createSpace).toHaveBeenCalledTimes(1);
    expect(createSpace).toHaveBeenCalledWith({ title: "旅行計畫" });
    finish(new Error("offline"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    fireEvent.keyDown(title, { key: "Enter" }); // a failed one can be tried again
    expect(createSpace).toHaveBeenCalledTimes(2);
  });
});
