import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import { isInside } from "../src/browser.ts";
import { StagedDownloads, UNCONFIRMED_MS } from "../src/staged-downloads.ts";
import { cleanup, tempPaths } from "./helpers.ts";

afterEach(cleanup);

function setUp() {
  const paths = tempPaths();
  mkdirSync(paths.downloads, { recursive: true });
  const clock = { now: 1_000_000 };
  /** As a start of Rei Link does: what it knows comes from the list on disk. */
  const open = () =>
    new StagedDownloads({
      list: paths.stagedList,
      isStaged: (path) => isInside(path, paths.downloads),
      now: () => clock.now,
      log: nullLogger,
    });
  const file = (name: string, dir = paths.downloads) => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, name);
    return path;
  };
  const later = () => {
    clock.now += UNCONFIRMED_MS + 1;
  };
  return { paths, clock, open, file, later };
}
const sent = async () => {};

describe("downloads waiting for the server", () => {
  it("deletes a copy when the server saved it, also after a restart, and keeps one it did not save", async () => {
    const { paths, open, file, later } = setUp();
    const saved = file("saved.pdf");
    const refused = file("refused.pdf");
    const first = open();
    await first.send("1", saved, sent);
    await first.send("2", refused, sent);
    expect(statSync(paths.stagedList).mode & 0o777).toBe(0o600);

    const second = open();
    second.confirm("1", true);
    second.confirm("2", false);
    expect(existsSync(saved)).toBe(false);
    expect(existsSync(paths.stagedList)).toBe(false);
    later();
    second.sweep();
    expect(existsSync(refused)).toBe(true);
  });

  it("deletes a copy nobody confirmed after a week, not before", async () => {
    const { clock, open, file } = setUp();
    const path = file("cut-off.pdf");
    await open().send("1", path, sent);
    clock.now += UNCONFIRMED_MS;
    open().sweep();
    expect(existsSync(path)).toBe(true);
    clock.now += 1;
    open().sweep();
    expect(existsSync(path)).toBe(false);
  });

  it("never deletes a copy that is still being sent", async () => {
    const { open, file, later } = setUp();
    const path = file("slow.zip");
    const downloads = open();
    let finish = () => {};
    const sending = downloads.send("1", path, () => new Promise<void>((resolve) => (finish = resolve)));
    later();
    downloads.sweep();
    expect(existsSync(path)).toBe(true);
    finish();
    await sending;
    downloads.sweep();
    expect(existsSync(path)).toBe(false);
  });

  it("never touches a file it did not list, one outside the folder, one that changed, or what a link points to", async () => {
    const { paths, open, file, later } = setUp();
    const unlisted = file("from-before.pdf");
    const outside = file("mine.pdf", join(paths.home, "Downloads"));
    const edited = file("edited.txt");
    const replaced = file("replaced.txt");
    const target = file("target.txt", join(paths.home, "Documents"));
    const pointer = join(paths.downloads, "pointer.txt");
    symlinkSync(target, pointer);
    const downloads = open();
    await downloads.send("1", outside, sent);
    await downloads.send("2", edited, sent);
    await downloads.send("3", replaced, sent);
    await downloads.send("4", pointer, sent);
    expect((JSON.parse(readFileSync(paths.stagedList, "utf8")) as { id: string }[]).map((e) => e.id)).toEqual([
      "2",
      "3",
    ]);
    writeFileSync(edited, "the owner's own words");
    writeFileSync(replaced, "REPLACED.TXT");
    utimesSync(replaced, new Date(5), new Date(5));

    downloads.confirm("1", true);
    downloads.confirm("4", true);
    later();
    open().sweep();
    for (const path of [unlisted, outside, edited, replaced, target, pointer])
      expect(existsSync(path), path).toBe(true);
  });

  it("deletes nothing when its list cannot be read or points elsewhere", async () => {
    const { paths, open, file, later } = setUp();
    const path = file("a.pdf");
    const outside = file("b.pdf", join(paths.home, "Documents"));
    await open().send("1", path, sent);
    const [entry] = JSON.parse(readFileSync(paths.stagedList, "utf8")) as { path: string }[];
    later();
    // An entry that fits a file outside the folder in everything else, and two that are not entries.
    const stat = lstatSync(outside, { bigint: true });
    const mark = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
    writeFileSync(paths.stagedList, JSON.stringify([{ ...entry, path: outside, mark }, { path }, null]));
    open().sweep();
    writeFileSync(paths.stagedList, "{ not json");
    const downloads = open();
    downloads.sweep();
    downloads.confirm("1", true);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it("a name or id Chrome uses again stands for the newest file", async () => {
    const { open, file } = setUp();
    const old = file("old.pdf");
    const path = file("report.pdf");
    const downloads = open();
    await downloads.send("7", old, sent);
    await downloads.send("7", path, sent);
    downloads.confirm("7", true);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(old)).toBe(true);
  });
});
