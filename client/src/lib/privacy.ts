import { apiRequest, apiUrl } from "@/client/client";
import type { PrivacyClearResult, RunningWork } from "@/api/api.types";
import { trackStartedFileImport } from "./fileImportJobs";
import { rememberMigrationJob } from "./databaseMigration";
import { rememberSession } from "./lastSession";
import { pageMemory } from "./pageMemory";
import { clearLog } from "./activityLog";
import { purgeBrowserData } from "./browserStorage";

export { purgeBrowserData };

/**
 * Nothing about the user's data is kept in the browser: uploaded files, tables, drafts, SQL text,
 * jobs and the activity log live in memory and are gone after a reload. Only display preferences
 * (language, theme, layout, last chosen DBMS) and connection profiles the user saved on purpose
 * (never with passwords) stay in localStorage, and "Clear data" removes the profiles too.
 */

/** Wipes everything on the server (overwriting files), then everything in this browser. */
export async function clearAllData(): Promise<PrivacyClearResult> {
  const result = await apiRequest("POST /dbf/privacy/clear");
  pageMemory.clear();
  clearLog();
  await purgeBrowserData({ keepProfiles: false });
  return result;
}

/**
 * When the page is closed or reloaded the server wipes its session right away instead of
 * waiting for the idle timeout. sendBeacon still runs while the page unloads.
 */
export function closeSessionOnExit(
  getSessionId: () => string | null,
): () => void {
  const close = () => {
    const id = getSessionId();
    if (!id) return;
    try {
      navigator.sendBeacon(
        apiUrl(`/dbf/session/${encodeURIComponent(id)}/close`),
        new Blob([""], { type: "text/plain" }),
      );
    } catch {
      /* The idle timeout and the next start clean up instead. */
    }
  };
  window.addEventListener("pagehide", close);
  return () => window.removeEventListener("pagehide", close);
}

const ENGINES = [
  "mysql",
  "mongo",
  "postgres",
  "mssql",
  "redis",
  "sqlite",
] as const;

/**
 * After a reload the browser knows nothing; the server still runs a transfer the user started.
 * Ask it, so the page can show progress and offer Stop again. Nothing is read from browser storage.
 */
export async function recoverRunningWork(): Promise<void> {
  let running: RunningWork;
  try {
    running = await Promise.race([
      apiRequest("GET /dbf/privacy/running"),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 3000),
      ),
    ]);
  } catch {
    return; // Backend not reachable yet: start clean.
  }
  // An old or foreign server may answer something else; only well-formed entries count.
  const imports = Array.isArray(running?.fileImports)
    ? running.fileImports
    : [];
  for (const job of imports) {
    if (typeof job?.sessionId !== "string" || typeof job.jobId !== "string")
      continue;
    const engine = ENGINES.find((e) => e === job.engine);
    if (!engine) continue;
    trackStartedFileImport(job.sessionId, engine, {
      jobId: job.jobId,
      state: "running",
    });
    rememberSession(job.sessionId);
  }
  if (typeof running?.migrationJob === "string")
    rememberMigrationJob(running.migrationJob);
}
