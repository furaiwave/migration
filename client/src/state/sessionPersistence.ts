import { checkpointWorkspace } from "./sessionPrivacy";
import { sessionId, sessionFiles, type SessionFiles } from "./sessionFiles";
import {
  savePhaseChanged,
  workspaceRestored,
  type WorkspaceData,
  type WorkspaceStore,
  type SessionFile,
} from "./workspaceStore";
const DB = "data-migrator:active-workspaces";
const TAB_KEY = "dbf-inspector:active-workspace";
const DAY = 24 * 60 * 60 * 1000;
interface Checkpoint {
  id: string;
  version: 1;
  updatedAt: number;
  workspace: WorkspaceData;
}
interface StoredFile {
  key: string;
  session: string;
  file: Blob;
}
function tabId(): string {
  try {
    const saved = sessionStorage.getItem(TAB_KEY);
    if (saved && /^[a-zA-Z0-9_-]{1,128}$/.test(saved)) return saved;
    const id = sessionId();
    sessionStorage.setItem(TAB_KEY, id);
    return id;
  } catch {
    return sessionId();
  }
}
export function openWorkspaceDatabase(
  factory: IDBFactory = globalThis.indexedDB,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!factory) {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const request = factory.open(DB, 1);
    let settled = false;
    const fail = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error("Session storage unavailable"));
      }
    };
    const timer = setTimeout(fail, 5000);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("sessions", { keyPath: "id" });
      db.createObjectStore("files", { keyPath: "key" }).createIndex(
        "session",
        "session",
      );
    };
    request.onerror = fail;
    request.onblocked = fail;
    request.onsuccess = () => {
      clearTimeout(timer);
      if (settled) {
        request.result.close();
        return;
      }
      settled = true;
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
  });
}
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Session storage failed"));
  });
}
function complete(transaction: IDBTransaction): Promise<void> {
  const finished = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = transaction.onabort = () =>
      reject(transaction.error ?? new Error("Session transaction failed"));
  });
  // A failed request may reject before the transaction is awaited.
  void finished.catch(() => {});
  return finished;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function fileReference(value: unknown): value is SessionFile {
  if (!isObject(value)) return false;
  return (
    typeof value.id === "string" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value.id) &&
    typeof value.name === "string" &&
    typeof value.type === "string" &&
    typeof value.relativePath === "string" &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    typeof value.lastModified === "number" &&
    Number.isFinite(value.lastModified)
  );
}
function checkpoint(value: unknown, id: string): Checkpoint | undefined {
  if (value === undefined) return;
  if (
    !isObject(value) ||
    value.id !== id ||
    value.version !== 1 ||
    typeof value.updatedAt !== "number" ||
    !isObject(value.workspace) ||
    !isObject(value.workspace.drafts) ||
    !isObject(value.workspace.files)
  )
    throw new Error("Invalid workspace checkpoint");
  for (const [key, entry] of Object.entries(value.workspace.drafts))
    if (key.length > 512 || !isObject(entry) || !Object.hasOwn(entry, "value"))
      throw new Error("Invalid workspace draft");
  for (const references of Object.values(value.workspace.files))
    if (!Array.isArray(references) || !references.every(fileReference))
      throw new Error("Invalid workspace files");
  return value as unknown as Checkpoint;
}
export async function restoreWorkspace(
  db: IDBDatabase,
  id: string,
  vault: SessionFiles,
): Promise<WorkspaceData | undefined> {
  const transaction = db.transaction(["sessions", "files"], "readonly");
  const done = complete(transaction);
  const savedPromise = result(
    transaction.objectStore("sessions").get(id) as IDBRequest<unknown>,
  );
  const filesPromise = result(
    transaction.objectStore("files").index("session").getAll(id) as IDBRequest<
      StoredFile[]
    >,
  );
  const [raw, stored] = await Promise.all([savedPromise, filesPromise]);
  await done;
  const saved = checkpoint(raw, id);
  if (!saved) return;
  const values = new Map(stored.map((value) => [value.key, value.file]));
  for (const references of Object.values(saved.workspace.files))
    for (const reference of references) {
      const bytes = values.get(id + ":" + reference.id);
      if (!(bytes instanceof Blob) || bytes.size !== reference.size)
        throw new Error("Missing session file");
      if (bytes instanceof File && bytes.name !== reference.name)
        throw new Error("Invalid session filename");
      const file =
        bytes instanceof File
          ? bytes
          : new File([bytes], reference.name, {
              type: reference.type,
              lastModified: reference.lastModified,
            });
      vault.restore(reference, file);
    }
  return saved.workspace;
}
export async function saveWorkspace(
  db: IDBDatabase,
  id: string,
  workspace: WorkspaceData,
  vault: SessionFiles,
  previous: ReadonlySet<string>,
): Promise<Set<string>> {
  const references = new Map(
    Object.values(workspace.files)
      .flat()
      .map((reference) => [reference.id, reference]),
  );
  const additions = [...references.values()]
    .filter((reference) => !previous.has(reference.id))
    .map((reference) => {
      const file = vault.get(reference.id);
      if (!file) throw new Error("Session file is unavailable");
      return { key: id + ":" + reference.id, session: id, file };
    });
  const transaction = db.transaction(["sessions", "files"], "readwrite");
  const done = complete(transaction);
  try {
    for (const file of additions) transaction.objectStore("files").put(file);
    for (const old of previous)
      if (!references.has(old))
        transaction.objectStore("files").delete(id + ":" + old);
    transaction.objectStore("sessions").put({
      id,
      version: 1,
      updatedAt: Date.now(),
      workspace,
    } satisfies Checkpoint);
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      /* The transaction may already have failed. */
    }
    await done.catch(() => {});
    throw error;
  }
  await done;
  return new Set(references.keys());
}
async function removeExpired(db: IDBDatabase, current: string): Promise<void> {
  const read = db.transaction("sessions", "readonly");
  const done = complete(read);
  const records = await result(
    read.objectStore("sessions").getAll() as IDBRequest<Checkpoint[]>,
  );
  await done;
  for (const item of records) {
    if (item.id === current || item.updatedAt > Date.now() - DAY) continue;
    const transaction = db.transaction(["sessions", "files"], "readwrite");
    const finished = complete(transaction);
    transaction.objectStore("sessions").delete(item.id);
    const cursor = transaction
      .objectStore("files")
      .index("session")
      .openKeyCursor(item.id);
    cursor.onsuccess = () => {
      const value = cursor.result;
      if (!value) return;
      transaction.objectStore("files").delete(value.primaryKey);
      value.continue();
    };
    await finished;
  }
}
export interface SessionPersistence {
  flush(): Promise<void>;
  dispose(): void;
}
export async function initializeWorkspace(
  store: WorkspaceStore,
  vault: SessionFiles = sessionFiles,
): Promise<SessionPersistence> {
  let opened: IDBDatabase | undefined;
  const id = tabId();
  try {
    const db = await openWorkspaceDatabase();
    opened = db;
    const restored = await restoreWorkspace(db, id, vault);
    if (restored) store.dispatch(workspaceRestored(restored));
    await removeExpired(db, id);
    store.dispatch(savePhaseChanged({ phase: restored ? "saved" : "ready" }));
  } catch {
    opened?.close();
    store.dispatch(savePhaseChanged({ phase: "error" }));
    return { flush: () => Promise.resolve(), dispose: () => {} };
  }
  const db = opened;
  if (!db) throw new Error("Session database is unavailable");
  let revision = store.getState().workspace.revision;
  let saved = revision;
  let files = new Set(
    Object.values(store.getState().workspace.files)
      .flat()
      .map((file) => file.id),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let disposed = false;
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    if (running) return running;
    running = (async () => {
      try {
        while (!disposed && saved !== store.getState().workspace.revision) {
          const state = store.getState().workspace;
          const saving = state.revision;
          files = await saveWorkspace(
            db,
            id,
            checkpointWorkspace(state),
            vault,
            files,
          );
          saved = saving;
        }
        if (!disposed) {
          vault.retain(
            new Set(
              Object.values(store.getState().workspace.files)
                .flat()
                .map((file) => file.id),
            ),
          );
          store.dispatch(
            savePhaseChanged({ phase: "saved", savedAt: Date.now() }),
          );
        }
      } catch {
        store.dispatch(savePhaseChanged({ phase: "error" }));
      }
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const unsubscribe = store.subscribe(() => {
    const next = store.getState().workspace.revision;
    if (next === revision || disposed) return;
    revision = next;
    store.dispatch(savePhaseChanged({ phase: "saving" }));
    clearTimeout(timer);
    timer = setTimeout(() => {
      void flush();
    }, 150);
  });
  const hide = () => {
    void flush();
  };
  window.addEventListener("pagehide", hide);
  document.addEventListener("visibilitychange", hide);
  return {
    flush,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", hide);
      db.close();
    },
  };
}
