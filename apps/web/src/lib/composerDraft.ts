import type { Attachment, LocationPoint, MessageMention, MessageReference, MessageSkill } from "@rei/protocol";

export interface DraftFile {
  library?: boolean;
  key: string;
  file: File;
  status: "uploading" | "ready" | "failed" | "rejected";
  attachment?: Attachment;
  error?: string;
  pastedText?: string;
}
/** A skill chip in the draft: pinned to the version seen at the draft's latest refresh. */
export interface DraftSkill extends MessageSkill {
  /** The agent can no longer use it (found on restore): the chip stays so the user can see and remove it. */
  unavailable?: boolean;
}
export interface ComposerDraft {
  text: string;
  mentions: MessageMention[];
  files: DraftFile[];
  /** Chips for the next message only; absent in drafts saved before skills could be chosen. */
  selectedSkills?: DraftSkill[];
  /** Selected message reference for the next reply; absent in older drafts. */
  replyTo?: MessageReference | null;
  /** The location attached to the next message; absent in older drafts. */
  location?: LocationPoint | null;
}
/** A loaded draft. `lostFiles` names the files whose contents this device no longer has: they are left out of `files`. */
export interface LoadedDraft extends ComposerDraft {
  lostFiles?: string[];
}

/** What the draft record keeps of a file. Its contents, when still needed, are in their own record (see `FileRecord`). */
interface StoredFile extends DraftFile {
  /** The contents (and pasted text) are in the files database. Absent in drafts saved with the file inside. */
  separate?: boolean;
}
type StoredDraft = Omit<ComposerDraft, "files"> & { files: StoredFile[] };
interface FileRecord {
  file: File;
  pastedText?: string;
}

// The contents have a database of their own rather than a second store in "rei-composer": raising that database's version
// would wait for every other tab that still runs an older app.
const DRAFTS = { name: "rei-composer", store: "drafts" };
const FILES = { name: "rei-composer-files", store: "files" };
const databases = new Map<string, Promise<IDBDatabase>>();
function db({ name, store }: typeof DRAFTS): Promise<IDBDatabase> {
  const open = databases.get(name);
  if (open) return open;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  databases.set(name, opening);
  opening.catch(() => databases.delete(name));
  return opening;
}
/** Runs one transaction; resolves with what `work` returned once it is committed. */
async function transact<T>(where: typeof DRAFTS, mode: IDBTransactionMode, work: (store: IDBObjectStore) => T) {
  const transaction = (await db(where)).transaction(where.store, mode);
  return new Promise<T>((resolve, reject) => {
    const result = work(transaction.objectStore(where.store));
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

const fileRecordKey = (sessionId: string, key: string) => `${sessionId}\n${key}`;
/** Every file record of a chat. */
const fileRange = (sessionId: string) => IDBKeyRange.bound(`${sessionId}\n`, `${sessionId}\n\uffff`);
/** Once a file is uploaded (or came from the Library) its contents can be fetched again; pasted text can be put back. */
const needsContents = (f: DraftFile) => !f.library && (!f.attachment || f.pastedText !== undefined);

/** The file records known to be stored for a chat, so typing does not look at them again. */
const storedFiles = new Map<string, string>();
async function saveFiles(sessionId: string, files: readonly DraftFile[]): Promise<void> {
  const needed = new Map(files.filter(needsContents).map((f) => [fileRecordKey(sessionId, f.key), f]));
  const signature = [...needed.keys()].join("\n");
  if (storedFiles.get(sessionId) === signature) return;
  storedFiles.delete(sessionId);
  await transact(FILES, "readwrite", (store) => {
    const keys = store.getAllKeys(fileRange(sessionId));
    keys.onsuccess = () => {
      const have = new Set(keys.result.map(String));
      for (const key of have) if (!needed.has(key)) store.delete(key);
      for (const [key, { file, pastedText }] of needed)
        if (!have.has(key))
          store.put({ file, ...(pastedText !== undefined ? { pastedText } : {}) } satisfies FileRecord, key);
    };
  });
  storedFiles.set(sessionId, signature);
}

const isEmpty = (d: ComposerDraft) =>
  !(d.text || d.files.length || d.mentions.length || d.selectedSkills?.length || d.replyTo || d.location);

async function writeDraft(sessionId: string, draft: ComposerDraft): Promise<void> {
  let failed: unknown;
  // Files that do not fit on this device must not take the text down with them.
  await saveFiles(sessionId, draft.files).catch((e) => {
    failed = e ?? new Error("The files could not be stored.");
  });
  const files = draft.files.map((f): StoredFile => {
    const { pastedText: _pastedText, ...rest } = f;
    return {
      ...rest,
      file: new File([], f.file.name, { type: f.file.type }),
      ...(needsContents(f) ? { separate: true } : {}),
    };
  });
  await transact(DRAFTS, "readwrite", (store) => {
    if (isEmpty(draft)) store.delete(sessionId);
    else store.put({ ...draft, files }, sessionId);
  });
  if (failed) throw failed;
}

async function readDraft(sessionId: string): Promise<LoadedDraft | undefined> {
  const request = await transact(DRAFTS, "readonly", (store) => store.get(sessionId));
  const draft = request.result as StoredDraft | undefined;
  if (!draft?.files.some((f) => f.separate)) return draft;
  const records = await transact(FILES, "readonly", (store) =>
    draft.files.map((f) => (f.separate ? store.get(fileRecordKey(sessionId, f.key)) : undefined)),
  ).catch(() => []);
  const lostFiles: string[] = [];
  const files = draft.files.flatMap(({ separate, ...f }, i): DraftFile[] => {
    if (!separate) return [f];
    const record = records[i]?.result as FileRecord | undefined;
    if (record) return [{ ...f, ...record }];
    if (f.attachment) return [f]; // uploaded: only the way back to pasted text is gone
    lostFiles.push(f.file.name);
    return [];
  });
  return { ...draft, files, ...(lostFiles.length ? { lostFiles } : {}) };
}

// One at a time and in order: a chat opened again right after it was left must read what was saved last.
let queue: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => {});
  return result;
}

export async function loadComposerDraft(sessionId: string): Promise<LoadedDraft | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  return inOrder(() => readDraft(sessionId));
}
/** Saves the draft; an empty one is removed. Rejects when part of it could not be stored, after saving what fits. */
export async function saveComposerDraft(sessionId: string, draft: ComposerDraft): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  return inOrder(() => writeDraft(sessionId, draft));
}
/** Adds text to the saved draft of a chat whose composer is not on screen. */
export async function appendToComposerDraft(
  sessionId: string,
  text: string,
  replyTo: MessageReference | null,
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  return inOrder(async () => {
    const { lostFiles: _lostFiles, ...draft } = (await readDraft(sessionId)) ?? { text: "", mentions: [], files: [] };
    await writeDraft(sessionId, {
      ...draft,
      text: draft.text ? `${draft.text}\n${text}` : text,
      replyTo: draft.replyTo ?? replyTo,
    });
  });
}
