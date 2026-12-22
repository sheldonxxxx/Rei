import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BlobStore, blobRefFor, concatBytes, parseBlobRef } from "../blobs/blob-store.ts";
import { randomBytes, toHex, utf8 } from "../util/encoding.ts";

/** One piece of a blob stored by parts: the text itself when small, else a shared part, or a shared list of pieces. */
type Entry = string | { p: string } | { l: string };

/** A part this small costs less written into the list than as a file and a reference to it. */
const INLINE_MAX = 256;
/**
 * About 1 part in 32 closes a list, so blobs with a long common history share whole lists instead of naming every part.
 * Cutting on the part's own hash keeps the cuts in place when the history loses items at the front.
 */
const closesList = (hex: string) => Number.parseInt(hex.slice(0, 2), 16) < 8;
const PARTS = ".parts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Blobs as files under `<root>/<first two hex>/<hex>`, written once (content-addressed, so rewrites are no-ops). A blob
 * stored by parts is `<hex>.parts`, a list naming files under `<root>/parts/`.
 *
 * Every write and `collect` runs without yielding, so a collection never sees a part before the list that names it.
 */
export class FolderBlobStore implements BlobStore {
  readonly root: string;
  /** Parts may be unused: at start, what a crash left; later, after a delete. */
  #unused = true;
  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true });
  }
  #path(ref: string): string {
    const hex = parseBlobRef(ref);
    return join(this.root, hex.slice(0, 2), hex);
  }
  #part(hex: string): string {
    return join(this.root, "parts", hex.slice(0, 2), hex);
  }
  #write(path: string, bytes: Uint8Array): void {
    if (existsSync(path)) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${toHex(randomBytes(4))}.tmp`;
    try {
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  #entries(path: string): Entry[] {
    return JSON.parse(readFileSync(path, "utf8")) as Entry[];
  }
  async put(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const ref = await blobRefFor(bytes);
    if (!(await this.has(ref))) this.#write(this.#path(ref), bytes);
    return ref;
  }
  async putParts(parts: readonly Uint8Array<ArrayBuffer>[]): Promise<string> {
    try {
      return await this.#putParts(parts);
    } catch (error) {
      // The parts written before it failed have no list: the next collection frees them.
      this.#unused = true;
      throw error;
    }
  }
  async #putParts(parts: readonly Uint8Array<ArrayBuffer>[]): Promise<string> {
    const whole = concatBytes(parts);
    const ref = await blobRefFor(whole);
    const path = this.#path(ref);
    const entries: Entry[] = [];
    let open: Entry[] = [];
    for (const part of parts) {
      if (part.length <= INLINE_MAX) {
        // Parts are cut from JSON text between values, so each one decodes on its own.
        open.push(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(part));
        continue;
      }
      const hex = sha256(part);
      this.#write(this.#part(hex), part);
      open.push({ p: hex });
      if (!closesList(hex)) continue;
      const list = utf8(JSON.stringify(open));
      const listHex = sha256(list);
      this.#write(`${this.#part(listHex)}${PARTS}`, list);
      entries.push({ l: listHex });
      open = [];
    }
    this.#write(`${path}${PARTS}`, utf8(JSON.stringify([...entries, ...open])));
    // A blob that was stored whole goes only once the parts give back the same bytes.
    if (existsSync(path) && this.#assemble(`${path}${PARTS}`)?.equals(whole)) rmSync(path);
    return ref;
  }
  /** The bytes a list stands for, or undefined when a file it names is gone. */
  #assemble(path: string): Buffer | undefined {
    const chunks: Uint8Array[] = [];
    const add = (entries: Entry[]): void => {
      for (const entry of entries) {
        if (typeof entry === "string") chunks.push(utf8(entry));
        else if ("p" in entry) chunks.push(readFileSync(this.#part(entry.p)));
        else add(this.#entries(`${this.#part(entry.l)}${PARTS}`));
      }
    };
    try {
      add(this.#entries(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return Buffer.concat(chunks);
  }
  async get(ref: string) {
    return this.read(ref);
  }
  /** `get` without the promise, for callers that cannot wait. */
  read(ref: string): Uint8Array<ArrayBuffer> | undefined {
    const path = this.#path(ref);
    if (existsSync(path)) return new Uint8Array(readFileSync(path));
    if (!existsSync(`${path}${PARTS}`)) return undefined;
    const data = this.#assemble(`${path}${PARTS}`);
    return data && new Uint8Array(data);
  }
  async has(ref: string) {
    const path = this.#path(ref);
    return existsSync(path) || existsSync(`${path}${PARTS}`);
  }
  async delete(ref: string) {
    const path = this.#path(ref);
    rmSync(path, { force: true });
    if (!existsSync(`${path}${PARTS}`)) return;
    rmSync(`${path}${PARTS}`);
    this.#unused = true;
  }
  async refs() {
    const refs = new Set<string>();
    for (const folder of this.#folders(this.root))
      for (const name of readdirSync(folder)) {
        const hex = name.endsWith(PARTS) ? name.slice(0, -PARTS.length) : name;
        if (/^[0-9a-f]{64}$/.test(hex)) refs.add(`sha256:${hex}`);
      }
    return [...refs];
  }
  /** The two-letter folders files are spread over. */
  #folders(root: string): string[] {
    return existsSync(root)
      ? readdirSync(root)
          .filter((name) => /^[0-9a-f]{2}$/.test(name))
          .map((name) => join(root, name))
      : [];
  }
  /** Mark and sweep: every list marks what it names, then the unmarked files under `parts/` go. */
  async collect() {
    if (!this.#unused) return;
    const used = new Set<string>();
    const mark = (entries: Entry[]): void => {
      for (const entry of entries) {
        if (typeof entry === "string") continue;
        if ("p" in entry) used.add(this.#part(entry.p));
        else {
          const list = `${this.#part(entry.l)}${PARTS}`;
          if (used.has(list) || !existsSync(list)) continue;
          used.add(list);
          mark(this.#entries(list));
        }
      }
    };
    for (const folder of this.#folders(this.root))
      for (const name of readdirSync(folder)) if (name.endsWith(PARTS)) mark(this.#entries(join(folder, name)));
    for (const folder of this.#folders(join(this.root, "parts")))
      for (const name of readdirSync(folder)) if (!used.has(join(folder, name))) rmSync(join(folder, name));
    this.#unused = false;
  }
}
