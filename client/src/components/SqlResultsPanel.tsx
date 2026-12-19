import { useEffect, useRef, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  Loader2,
  MessageSquareText,
  Network,
  Pencil,
  Table2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { getLanguage, translate, useLanguage } from "@/i18n";
import type { QueryTab, EditSession, ResultView } from "@/lib/sqlWorkspace";
import { SqlResultGrid } from "./SqlResultGrid";
import { SqlPlanView } from "./SqlPlanView";
import { Button } from "./ui/button";

const time = (at: number) =>
  new Date(at).toLocaleTimeString(getLanguage(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * The lower half of the editor: one tab per result set, the run log and the plan, with
 * editing controls for a result that comes from one table.
 */
export function SqlResultsPanel({
  tab,
  view,
  onView,
  running,
  status,
  placeholder,
  editing,
  editable,
  readOnly = false,
  editMessage,
  onStartEdit,
  onStopEdit,
  onEdit,
  onDiscard,
  onReview,
}: {
  tab: QueryTab;
  view: ResultView;
  onView(view: ResultView): void;
  running: boolean;
  /** Shown while a run is in progress. */
  status: string;
  /** Shown before the first run. */
  placeholder: ReactNode;
  editing: EditSession | null;
  /** Whether the shown result comes from one table and can be edited. */
  editable: boolean;
  /** A read-only connection turns editing off. */
  readOnly?: boolean;
  editMessage: string;
  onStartEdit(): void;
  onStopEdit(): void;
  onEdit(row: number, column: number, value: string | null | undefined): void;
  onDiscard(): void;
  onReview(): void;
}) {
  useLanguage();
  const report = tab.report;
  const sets = report?.sets ?? [];
  const index = typeof view === "number" ? Math.min(view, Math.max(0, sets.length - 1)) : -1;
  const result = index >= 0 ? sets[index] : undefined;
  const log = tab.log ?? [];
  const logEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (view === "messages") logEnd.current?.scrollIntoView({ block: "nearest" });
  }, [view, log.length]);
  const changes = editing ? [...editing.edits.values()].filter((row) => row.size).length : 0;
  const editingThis = !!editing && editing.set === index;
  const tools =
    result && result.columns.length > 0 ? (
      editingThis ? (
        <span className="sql-edit-tools" role="group" aria-label={translate("Editing")}>
          <span className="sql-edit-count">
            {translate("{0} changed rows", [changes])}
          </span>
          <Button size="sm" variant="ghost" disabled={!changes || running} onClick={onDiscard}>
            <Undo2 /> {translate("Discard")}
          </Button>
          <Button size="sm" disabled={!changes || running} onClick={onReview}>
            <Upload /> {translate("Review and apply")}
          </Button>
          <Button size="sm" variant="ghost" aria-label={translate("Stop editing")} title={translate("Stop editing")} onClick={onStopEdit}>
            <X />
          </Button>
        </span>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={!editable || running || readOnly}
          title={translate(readOnly ? "Read-only connection: editing is off" : editable ? "Edit values in this table" : "Only a SELECT from one table can be edited")}
          onClick={onStartEdit}
        >
          <Pencil /> {translate("Edit data")}
        </Button>
      )
    ) : null;
  return (
    <div className="sql-results-panel">
      <div className="sql-result-heading">
        <div className="sql-result-tabs" role="tablist" aria-label={translate("Query results")}>
          {sets.map((set, i) => (
            <button
              key={i}
              role="tab"
              className="sql-result-tab"
              aria-selected={view === i}
              aria-pressed={view === i}
              onClick={() => onView(i)}
            >
              <Table2 size={13} />
              {translate("Result {0}", [i + 1])}{" "}
              <span>{set.columns.length ? set.rows.length.toLocaleString(getLanguage()) : (set.affectedRows ?? "OK")}</span>
            </button>
          ))}
          <button
            role="tab"
            className="sql-messages-tab"
            aria-selected={view === "messages"}
            onClick={() => onView("messages")}
          >
            <MessageSquareText size={13} />
            {translate("Messages")}
            {report?.error && <AlertTriangle size={12} className="text-destructive" />}
          </button>
          {tab.plan && (
            <button role="tab" className="sql-plan-tab" aria-selected={view === "plan"} onClick={() => onView("plan")}>
              <Network size={13} />
              {translate("Plan")}
            </button>
          )}
        </div>
        <span className="sql-result-meta">
          {running ? (
            <span role="status">
              <Loader2 size={13} className="animate-spin" />
              {status}
            </span>
          ) : (
            report && (
              <>
                {report.error ? <AlertTriangle size={12} /> : <Check size={12} />}
                {report.elapsedMs.toLocaleString(getLanguage())} ms · {tab.connection}
              </>
            )
          )}
        </span>
      </div>
      {tab.stopped && (
        <p className="sql-notice is-warning">
          {translate(
            tab.stopped === "dump"
              ? "Local query stopped. The dump will reload on the next run."
              : "Request stopped. Check the database before repeating writes.",
          )}
        </p>
      )}
      {report?.error && (
        <p className="sql-error" role="alert">
          {translate(report.error.message)}
          {report.error.code && <> · {report.error.code}</>}
          {report.error.position && (
            <>
              {" "}
              · {translate("Position")}: {report.error.position}
            </>
          )}
        </p>
      )}
      {editMessage && <p className="sql-error">{translate(editMessage)}</p>}
      {view === "messages" ? (
        <div className="sql-messages" role="log" aria-label={translate("Messages")}>
          {log.map((entry) => (
            <div key={entry.id} className={"sql-log-line is-" + entry.level}>
              <time>{time(entry.at)}</time>
              <span>
                {translate(entry.text, entry.args)}
                {entry.level === "error" && report?.error && entry === log.findLast((e) => e.level === "error") && (
                  <>
                    {report.error.code && <> · {report.error.code}</>}
                    {report.error.position && <> · {translate("Position")}: {report.error.position}</>}
                  </>
                )}
              </span>
              {entry.sql && <code title={entry.sql}>{entry.sql}</code>}
            </div>
          ))}
          {!log.length && <p className="sql-sidebar-hint">{translate("Messages from your queries appear here.")}</p>}
          <div ref={logEnd} />
        </div>
      ) : view === "plan" && tab.plan ? (
        <SqlPlanView plan={tab.plan} />
      ) : result ? (
        <SqlResultGrid
          key={tab.id + ":" + index + ":" + report?.elapsedMs + ":" + (tab.ran ?? "")}
          result={result}
          tools={tools}
          editing={
            editingThis && editing
              ? { keys: editing.keys, editable: editing.editable, edits: editing.edits, onEdit }
              : null
          }
        />
      ) : (
        !running && !report?.error && placeholder
      )}
    </div>
  );
}
