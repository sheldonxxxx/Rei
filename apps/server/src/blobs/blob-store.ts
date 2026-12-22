import { sha256Hex } from "../util/encoding.ts";

/** Content-addressed blobs. A folder today, R2 later. A ref is `sha256:<hex>`. */
export interface BlobStore {
  put(bytes: Uint8Array<ArrayBuffer>): Promise<string>;
  /**
   * Stores the concatenation of `parts`, each a piece of UTF-8 text, under the ref `put` would give it. A part that
   * other blobs also hold is kept once. A blob already stored whole changes to this form.
   */
  putParts(parts: readonly Uint8Array<ArrayBuffer>[]): Promise<string>;
  get(ref: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  has(ref: string): Promise<boolean>;
  /** Removes a blob; a missing one is not an error. */
  delete(ref: string): Promise<void>;
  /** Frees the parts no blob uses any more. Call after deleting. */
  collect(): Promise<void>;
  /** Every blob stored now. */
  refs(): Promise<string[]>;
}

export async function blobRefFor(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return `sha256:${await sha256Hex(bytes)}`;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

export function parseBlobRef(ref: string): string {
  const m = /^sha256:([0-9a-f]{64})$/.exec(ref);
  if (!m) throw new Error("invalid blob ref");
  return m[1]!;
}

/** In-memory store for tests of code that only needs the interface. */
export class MemoryBlobStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  async put(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const ref = await blobRefFor(bytes);
    this.blobs.set(ref, bytes);
    return ref;
  }
  async putParts(parts: readonly Uint8Array<ArrayBuffer>[]): Promise<string> {
    return this.put(concatBytes(parts));
  }
  async get(ref: string) {
    return this.blobs.get(ref);
  }
  async has(ref: string) {
    return this.blobs.has(ref);
  }
  async delete(ref: string) {
    this.blobs.delete(ref);
  }
  async collect() {}
  async refs() {
    return [...this.blobs.keys()];
  }
}
