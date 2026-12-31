import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb } from "../test/fakeIndexedDb.ts";
import type { ComposerDraft, DraftFile } from "./composerDraft.ts";

let idb: ReturnType<typeof fakeIndexedDb>;
let drafts: typeof import("./composerDraft.ts");
beforeEach(async () => {
  idb = fakeIndexedDb();
  for (const [name, value] of Object.entries(idb.globals)) vi.stubGlobal(name, value);
  vi.resetModules(); // the open databases are kept by the module
  drafts = await import("./composerDraft.ts");
});
afterEach(() => vi.unstubAllGlobals());

const BIG = 50_000;
const uploading = (over: Partial<DraftFile> = {}): DraftFile => ({
  key: "f1",
  file: new File(["x".repeat(BIG)], "video.mp4", { type: "video/mp4" }),
  status: "uploading",
  ...over,
});
const attachment = {
  id: "att1",
  name: "video.mp4",
  size: BIG,
  mediaType: "video/mp4",
  fileId: "fil1",
  versionId: "v1",
};
const draft = (over: Partial<ComposerDraft> = {}): ComposerDraft => ({ text: "", mentions: [], files: [], ...over });
/** Every file with contents that was written, wherever it was put. */
const bytesWritten = () => {
  const sizes: number[] = [];
  const visit = (value: unknown): void => {
    if (value instanceof File) sizes.push(value.size);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  for (const w of idb.writes) visit(w.value);
  return sizes.filter((n) => n > 0);
};

describe("composer drafts", () => {
  it("stores a file's contents once, however much is typed beside it", async () => {
    const files = [uploading()];
    for (const text of ["h", "he", "hel", "hell", "hello"])
      await drafts.saveComposerDraft("s1", draft({ text, files }));
    expect(bytesWritten()).toEqual([BIG]);
    const back = await drafts.loadComposerDraft("s1");
    expect(back?.text).toBe("hello");
    expect(back?.files[0]?.file.size).toBe(BIG);
    expect(back?.files[0]?.file.name).toBe("video.mp4");
  });

  it("drops the contents once the file is uploaded, and keeps pasted text so it can still be put back", async () => {
    await drafts.saveComposerDraft("s1", draft({ files: [uploading()] }));
    await drafts.saveComposerDraft("s1", draft({ files: [uploading({ status: "ready", attachment })] }));
    expect(idb.rows("rei-composer-files", "files").size).toBe(0);
    const [file] = (await drafts.loadComposerDraft("s1"))!.files;
    expect(file).toMatchObject({ status: "ready", attachment });
    expect(file?.file.name).toBe("video.mp4");

    const pasted = uploading({ key: "f2", status: "ready", attachment, pastedText: "a long paste" });
    await drafts.saveComposerDraft("s1", draft({ files: [pasted] }));
    expect((await drafts.loadComposerDraft("s1"))!.files[0]?.pastedText).toBe("a long paste");
  });

  it("removes the draft and its files when it is emptied, and leaves other chats alone", async () => {
    await drafts.saveComposerDraft("s1", draft({ text: "one", files: [uploading()] }));
    await drafts.saveComposerDraft("s10", draft({ text: "ten", files: [uploading()] }));
    await drafts.saveComposerDraft("s1", draft());
    expect(await drafts.loadComposerDraft("s1")).toBeUndefined();
    expect((await drafts.loadComposerDraft("s10"))?.files[0]?.file.size).toBe(BIG);
  });

  it("still saves the text when a file does not fit on the device, and says so", async () => {
    await drafts.saveComposerDraft("s1", draft({ text: "short" }));
    idb.full.add("rei-composer-files");
    await expect(
      drafts.saveComposerDraft("s1", draft({ text: "still here", files: [uploading()] })),
    ).rejects.toBeTruthy();
    const back = await drafts.loadComposerDraft("s1");
    expect(back?.text).toBe("still here");
    expect(back?.files).toEqual([]); // no empty file in its place
    expect(back?.lostFiles).toEqual(["video.mp4"]);
  });

  it("reads a draft saved by an earlier version, with the file inside it", async () => {
    await drafts.saveComposerDraft("s1", draft({ text: "x" }));
    idb.rows("rei-composer", "drafts").set("s1", draft({ text: "old", files: [uploading({ status: "failed" })] }));
    const back = await drafts.loadComposerDraft("s1");
    expect(back?.files[0]?.file.size).toBe(BIG);
  });

  it("adds text to the saved draft of a chat that is not open", async () => {
    await drafts.saveComposerDraft("s1", draft({ text: "first", files: [uploading()] }));
    await drafts.appendToComposerDraft("s1", "second", null);
    const back = await drafts.loadComposerDraft("s1");
    expect(back?.text).toBe("first\nsecond");
    expect(back?.files[0]?.file.size).toBe(BIG);
    await drafts.appendToComposerDraft("s2", "alone", null);
    expect((await drafts.loadComposerDraft("s2"))?.text).toBe("alone");
  });
});
