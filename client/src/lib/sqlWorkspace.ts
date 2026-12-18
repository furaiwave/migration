import type { QueryReport, SqlExplorerSource } from "@/api/sql-editor.types";
import type { QueryPlan } from "./sqlExplain";
import type { ResultEdits } from "./sqlEdits";

/** A line of a query tab's output log, shown under Messages. */
export interface LogEntry {
  id: string;
  at: number;
  level: "info" | "error" | "warning";
  /** English message key and its arguments, translated when shown. */
  text: string;
  args?: (string | number)[];
  /** The start of the SQL that produced it. */
  sql?: string;
}
export interface QueryTab {
  id: string;
  number: number;
  name?: string;
  sql: string;
  report?: QueryReport;
  /** The SQL that produced the report, and its offset in the script. */
  ran?: string;
  ranFrom?: number;
  connection?: string;
  stopped?: SqlExplorerSource;
  plan?: QueryPlan;
  log?: LogEntry[];
}
export interface HistoryItem {
  id: string;
  sql: string;
  label: string;
  elapsed: number;
  failed: boolean;
  at?: number;
}
/** Editing of one result set: the table it came from and the staged changes. */
export interface EditSession {
  set: number;
  path: string[];
  keys: number[];
  editable: ReadonlySet<number>;
  edits: ResultEdits;
}
/** Which panel of the results area is shown: a result set by index, the log or the plan. */
export type ResultView = number | "messages" | "plan";

const LOG_LIMIT = 200;
const preview = (sql: string) => {
  const line = sql.trim().replace(/\s+/g, " ");
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
};

/** Log lines describing a finished run: one per result set, or the error. */
export function runLog(report: QueryReport, sql: string, id: () => string): LogEntry[] {
  const at = Date.now();
  const entries: LogEntry[] = [];
  const base = { at, sql: preview(sql) };
  report.sets.forEach((set, index) => {
    if (set.columns.length)
      entries.push({ ...base, id: id(), level: set.truncated ? "warning" : "info", text: set.truncated ? "Result {0}: first {1} rows retained" : "Result {0}: {1} rows", args: [index + 1, set.rows.length] });
    else if (set.affectedRows !== null)
      entries.push({ ...base, id: id(), level: "info", text: "Statement {0}: {1} rows affected", args: [index + 1, set.affectedRows] });
    else entries.push({ ...base, id: id(), level: "info", text: "Statement {0}: completed", args: [index + 1] });
  });
  if (report.error)
    entries.push({
      ...base,
      id: id(),
      level: "error",
      text: report.error.message,
      args: [],
    });
  entries.push({ ...base, id: id(), level: "info", text: "Finished in {0} ms", args: [report.elapsedMs] });
  return entries;
}

export const appendLog = (log: LogEntry[] | undefined, entries: LogEntry[]) =>
  [...(log ?? []), ...entries].slice(-LOG_LIMIT);
