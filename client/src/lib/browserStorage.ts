/**
 * App data in the browser's own stores. Only display preferences stay (language, theme, layout,
 * last chosen DBMS), plus connection profiles the user saved on purpose (never with passwords) and
 * ER diagram layouts (hashed table ids and coordinates, no names) until "Clear data". Everything else is removed: what older versions kept (sessions, uploaded
 * files, drafts in IndexedDB) and anything that may have been cached.
 */

const PREFERENCES = new Set([
  "dbf-inspector:language:v2",
  "dbf-inspector:theme",
  "dbf-inspector:database-workspace-mode",
  "dbf-inspector:export-target",
  "dbf-inspector:sidebar",
]);
const PROFILES = "data-migrator:sql-connections";
/** Remembered ER diagram layouts: a hash of where the database is, holding hashed ids and points. */
const DIAGRAM_LAYOUT = /^dbf-inspector:er-layout:[0-9a-f]{16}$/;
/** Stores written by earlier versions, which kept sessions in the browser. */
const LEGACY_DATABASES = ["data-migrator:active-workspaces"];
const APP_KEY = /^(dbf-inspector|data-migrator):/;

function appKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && APP_KEY.test(key)) keys.push(key);
  }
  return keys;
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Removes app data from every browser store. At startup (`keepProfiles`) it only removes what
 * older versions saved there; "Clear data" also removes saved connection profiles.
 */
export async function purgeBrowserData({
  keepProfiles,
}: {
  keepProfiles: boolean;
}): Promise<void> {
  try {
    for (const key of appKeys(localStorage))
      if (
        !PREFERENCES.has(key) &&
        !(keepProfiles && (key === PROFILES || DIAGRAM_LAYOUT.test(key)))
      )
        localStorage.removeItem(key);
  } catch {
    /* Storage blocked: nothing could have been saved there either. */
  }
  try {
    sessionStorage.clear();
  } catch {
    /* Storage blocked. */
  }
  try {
    const names = new Set(LEGACY_DATABASES);
    // The page's origin belongs to this app alone, so every database here is ours.
    const listed = await indexedDB.databases?.().catch(() => []);
    for (const db of listed ?? []) if (db.name) names.add(db.name);
    await Promise.all([...names].map(deleteDatabase));
  } catch {
    /* IndexedDB unavailable. */
  }
  try {
    if ("caches" in globalThis)
      for (const key of await caches.keys()) await caches.delete(key);
  } catch {
    /* Cache API unavailable. */
  }
}

