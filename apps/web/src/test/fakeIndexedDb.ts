// happy-dom has no IndexedDB. This is the small part of it the composer drafts use, kept in memory; `writes` records
// every put, so a test can say what was stored and how often.
type Row = Map<string, unknown>;
interface Request {
  result: unknown;
  error: Error | null;
  onsuccess?: () => void;
  onerror?: () => void;
  onupgradeneeded?: () => void;
}

export function fakeIndexedDb() {
  const databases = new Map<string, Map<string, Row>>();
  const writes: { db: string; key: string; value: unknown }[] = [];
  /** Names of databases whose writes fail, as when the device is full. */
  const full = new Set<string>();

  const request = (): Request => ({ result: undefined, error: null });
  const transaction = (db: string, stores: Map<string, Row>, name: string) => {
    const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error: Error | null } = {
      error: null,
    };
    let open = 0;
    const settle = () =>
      queueMicrotask(() => {
        if (open > 0) return;
        if (tx.error) tx.onabort?.();
        else tx.oncomplete?.();
      });
    const run = (work: () => unknown) => {
      const r = request();
      open++;
      queueMicrotask(() => {
        try {
          r.result = work();
          r.onsuccess?.();
        } catch (e) {
          tx.error = e as Error;
          r.onerror?.();
        }
        open--;
        settle();
      });
      return r;
    };
    const rows = stores.get(name)!;
    return Object.assign(tx, {
      objectStore: () => ({
        get: (key: string) => run(() => rows.get(key)),
        put: (value: unknown, key: string) =>
          run(() => {
            if (full.has(db)) throw new Error("QuotaExceededError");
            writes.push({ db, key, value });
            rows.set(key, value);
          }),
        delete: (key: string) => run(() => void rows.delete(key)),
        getAllKeys: (range: { lower: string; upper: string }) =>
          run(() => [...rows.keys()].filter((k) => k >= range.lower && k <= range.upper).sort()),
      }),
    });
  };
  const indexedDB = {
    open(name: string) {
      const r = request();
      queueMicrotask(() => {
        const fresh = !databases.has(name);
        const stores = databases.get(name) ?? new Map<string, Row>();
        databases.set(name, stores);
        r.result = {
          createObjectStore: (store: string) => stores.set(store, new Map()),
          transaction: (store: string) => transaction(name, stores, store),
        };
        if (fresh) r.onupgradeneeded?.();
        r.onsuccess?.();
      });
      return r;
    },
  };
  return {
    writes,
    full,
    rows: (db: string, store: string) => databases.get(db)?.get(store) ?? new Map<string, unknown>(),
    globals: { indexedDB, IDBKeyRange: { bound: (lower: string, upper: string) => ({ lower, upper }) } },
  };
}
