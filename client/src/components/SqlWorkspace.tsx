import { useSessionState } from "@/state/hooks";
import {
  lazy,
  Suspense,
  useMemo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AlignLeft,
  Check,
  Clock3,
  Database,
  FastForward,
  FileCode2,
  FolderOpen,
  Gauge,
  Copy,
  Eye,
  Hash,
  ListChecks,
  Loader2,
  Lock,
  LockOpen,
  PencilLine,
  ScrollText,
  SquarePlus,
  Network,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Square,
  Table2,
  Unplug,
  Waypoints,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { apiRequest } from "@/client/client";
import type { NativeSchema } from "@/api/api.types";
import type {
  EditorConnection,
  QueryReport,
  SqlDialect,
  SqlExplorerSource,
  SqlExplorerState,
} from "@/api/sql-editor.types";
import { translate, useLanguage } from "@/i18n";
import { getNativeTarget } from "@/lib/nativeTarget";
import { errorMessage } from "@/lib/errors";
import {
  downloadText,
  editorId,
  ENGINE_NAMES,
  ENGINE_PORTS,
  connectionBody,
  connectionLabel,
  safeConnection,
  isEditorEngine,
  loadConnections,
  quoteIdentifier,
  saveConnections,
  selectFrom,
  type ConnectionProfile,
} from "@/lib/sqlEditor";
import { isBinarySqlDump } from "@/lib/sqlDump";
import { LocalDumpSession } from "@/lib/sqlDumpQuery";
import {
  objectPath,
  structureFromDump,
  type SchemaTreeNode,
  type StructureObject,
  type StructureReport,
} from "@/lib/schemaTree";
import {
  canAnalyze,
  explainRuns,
  explainSql,
  parsePlan,
} from "@/lib/sqlExplain";
import {
  applyEdits,
  editTarget,
  isPlainColumn,
  primaryKeySql,
  updateScript,
} from "@/lib/sqlEdits";
import { readOnlyPrefix, scriptRisks, type Danger } from "@/lib/sqlSafety";
import {
  countSql,
  createTableSql,
  definitionQuery,
  distinctValuesSql,
  insertSql,
  selectColumnsSql,
  updateSql as updateTemplate,
  type TemplateObject,
} from "@/lib/sqlTemplates";
import {
  appendLog,
  runLog,
  type EditSession,
  type HistoryItem,
  type LogEntry,
  type QueryTab,
  type ResultView,
} from "@/lib/sqlWorkspace";
import { useSplitter } from "@/hooks/useSplitter";
import type { DumpFormat, SqlDumpLoader } from "@/hooks/useSqlDump";
import { DatabaseSchemaTree } from "./DatabaseSchemaTree";

// React Flow and ELK load only when a diagram is opened.
const ErDiagramPanel = lazy(() => import("./ErDiagramPanel"));
import {
  SqlCodeEditor,
  type EditorCommand,
  type SqlCodeHandle,
} from "./SqlCodeEditor";
import { SqlConnectionDialog } from "./SqlConnectionDialog";
import { SqlResultsPanel } from "./SqlResultsPanel";
import { SqlTreeMenu, type TreeMenuItem } from "./SqlTreeMenu";
import { Button } from "./ui/button";
import "./sql-editor.css";

const MAX_SQL_BYTES = 196608;
const DANGER_TEXT: Record<Danger, string> = {
  drop: "Statement {0} drops an object",
  truncate: "Statement {0} empties a table with TRUNCATE",
  "delete-all": "Statement {0} deletes every row: DELETE without WHERE",
  "update-all": "Statement {0} changes every row: UPDATE without WHERE",
};

function initialConnection(): EditorConnection {
  const target = getNativeTarget(),
    engine =
      target.active && isEditorEngine(target.active)
        ? target.active
        : "postgres";
  const server = target.servers[engine];
  return {
    engine,
    host: server?.host ?? "127.0.0.1",
    port: server?.port ?? ENGINE_PORTS[engine],
    user: "",
    password: "",
    database: "",
    encrypt: true,
    trustServerCertificate: false,
  };
}
function makeTab(
  number: number,
  sql = "SELECT 1 AS result;",
  name?: string,
): QueryTab {
  return { id: editorId(), number, sql, name };
}
const sameName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
/** The tree object a query names: exact path first, then by table name in the default schema. */
function findObject(
  report: StructureReport | null,
  path: readonly string[],
  defaultSchema: string | undefined,
) {
  const objects = report?.objects ?? [];
  const exact = objects.find((o) => {
    const p = objectPath(o);
    return (
      p.length >= path.length &&
      p.slice(-path.length).every((part, i) => sameName(part, path[i]))
    );
  });
  if (exact || path.length > 1) return exact ?? null;
  return (
    objects.find(
      (o) =>
        sameName(o.name, path[0]) &&
        (!defaultSchema || sameName(o.schema, defaultSchema)),
    ) ??
    objects.find((o) => sameName(o.name, path[0])) ??
    null
  );
}

interface SqlWorkspaceProps {
  dump: SqlDumpLoader;
  explorer: SqlExplorerState;
  onExplorerChange(explorer: SqlExplorerState): void;
}

export default function SqlWorkspace({
  dump,
  explorer,
  onExplorerChange,
}: SqlWorkspaceProps) {
  const { source, panel: side } = explorer;
  const setSide = (panel: SqlExplorerState["panel"]) =>
    onExplorerChange({ source, panel });
  useLanguage();
  const [form, setForm] = useSessionState("editor.form", initialConnection);
  const [connected, setConnected] = useState<EditorConnection | null>(null);
  const [schema, setSchema] = useState<NativeSchema | null>(null);
  const [diagramOpen, setDiagramOpen] = useState(false);
  const diagramButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  // Focus goes back to the Diagram button once the modal is gone (while it is open the button is
  // inert and cannot take focus). Open in editor leaves focus to the new tab.
  useEffect(() => {
    if (diagramOpen || !returnFocus.current) return;
    returnFocus.current = false;
    diagramButton.current?.focus();
  }, [diagramOpen]);
  const [databases, setDatabases] = useState<string[]>([]);
  const [profiles, setProfiles] = useState(loadConnections);
  const [connecting, setConnecting] = useState(false);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [tabs, setTabs] = useSessionState<QueryTab[]>("editor.tabs", () => [
    makeTab(1),
  ]);
  const [active, setActive] = useSessionState(
    "editor.active",
    () => tabs[0].id,
  );
  const [view, setView] = useSessionState<ResultView>("editor.view", 0);
  const [limit, setLimit] = useSessionState("editor.limit", 1000);
  const [history, setHistory] = useSessionState<HistoryItem[]>(
    "editor.history",
    [],
  );
  const [explorerWidth, setExplorerWidth] = useSessionState(
    "editor.explorerWidth",
    280,
  );
  const [editorHeight, setEditorHeight] = useSessionState(
    "editor.editorHeight",
    260,
  );
  const [readOnly, setReadOnly] = useSessionState("editor.readOnly", false);
  const [treeMenu, setTreeMenu] = useState<{
    node: SchemaTreeNode;
    at: { x: number; y: number };
    opener: HTMLElement;
  } | null>(null);
  const [editSessions, setEditSessions] = useState<Record<string, EditSession>>(
    {},
  );
  const [editMessage, setEditMessage] = useState("");
  const [review, setReview] = useState<string | null>(null);
  const editor = useRef<SqlCodeHandle>(null);
  const file = useRef<HTMLInputElement>(null);
  const dumpFile = useRef<HTMLInputElement>(null);
  const reviewDialog = useRef<HTMLDialogElement>(null);
  const localDump = useRef<LocalDumpSession | null>(null);
  const sequence = useRef(Math.max(1, ...tabs.map((tab) => tab.number)));
  const run = useRef<{
    id: string;
    tab: string;
    controller: AbortController;
    local: LocalDumpSession | null;
  } | null>(null);
  const metadata = useRef<AbortController | null>(null);
  const current = tabs.find((tab) => tab.id === active) ?? tabs[0];
  const live = tabs.find((tab) => tab.id === busy);
  const dumpDialect = dump.schema?.dialect;
  const canRunDump = !!dump.file && !!dumpDialect;
  const canRun = source === "dump" ? canRunDump : !!connected;
  const running = busy !== null;
  const explorerSplit = useSplitter({
    size: explorerWidth,
    min: 190,
    max: 560,
    axis: "x",
    onChange: setExplorerWidth,
  });
  const editorSplit = useSplitter({
    size: editorHeight,
    min: 110,
    max: 900,
    axis: "y",
    onChange: setEditorHeight,
  });

  useEffect(
    () => () => {
      const pending = run.current;
      run.current = null;
      pending?.controller.abort();
      metadata.current?.abort();
      metadata.current = null;
    },
    [],
  );
  useEffect(
    () => () => {
      const session = localDump.current;
      if (
        !session ||
        session.file !== dump.file ||
        session.dialect !== dumpDialect
      )
        return;
      if (run.current?.local === session) run.current.controller.abort();
      session.close();
      localDump.current = null;
    },
    [dump.file, dumpDialect],
  );
  useEffect(() => {
    const element = reviewDialog.current;
    if (review !== null && element && !element.open) element.showModal();
    if (review === null && element?.open) element.close();
  }, [review]);

  const stop = () => run.current?.controller.abort();
  const disconnect = () => {
    stop();
    metadata.current?.abort();
    metadata.current = null;
    setConnected(null);
    setSchema(null);
    setConnecting(false);
  };
  const change = (patch: Partial<EditorConnection>) => {
    setForm((value) => ({ ...value, ...patch }));
    setConnectionError("");
  };
  const connect = async (catalog = false) => {
    if (run.current) return;
    metadata.current?.abort();
    const controller = new AbortController();
    metadata.current = controller;
    const connection = { ...form };
    setConnecting(true);
    setConnectionError("");
    try {
      if (catalog) {
        const data = await apiRequest("POST /dbf/native/catalog", {
          body: connectionBody(connection, readOnly),
          signal: controller.signal,
        });
        if (metadata.current === controller) setDatabases([...data.databases]);
      } else {
        const data = await apiRequest("POST /dbf/native/inspect", {
          body: connectionBody(connection, readOnly),
          signal: controller.signal,
        });
        if (metadata.current === controller) {
          setConnected(connection);
          setSchema(data);
          setConnectionOpen(false);
          setError("");
          if (source === "database") setSide("schema");
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) setConnectionError(errorMessage(e));
    } finally {
      if (metadata.current === controller) {
        metadata.current = null;
        setConnecting(false);
      }
    }
  };
  // Refreshing the tree keeps the open connection and its settings, whatever the draft says.
  const refresh = async () => {
    if (!connected || run.current) return;
    metadata.current?.abort();
    const controller = new AbortController();
    metadata.current = controller;
    setConnecting(true);
    try {
      const data = await apiRequest("POST /dbf/native/inspect", {
        body: connectionBody(connected, readOnly),
        signal: controller.signal,
      });
      if (metadata.current === controller) setSchema(data);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (metadata.current === controller) {
        metadata.current = null;
        setConnecting(false);
      }
    }
  };

  const newTab = useCallback(
    (sql?: string, name?: string) => {
      const tab = makeTab(++sequence.current, sql, name);
      setTabs((value) => [...value, tab]);
      setActive(tab.id);
      setView(0);
      return tab;
    },
    [setTabs, setActive, setView],
  );
  const patchTab = useCallback(
    (id: string, patch: (tab: QueryTab) => Partial<QueryTab>) =>
      setTabs((value) =>
        value.map((tab) => (tab.id === id ? { ...tab, ...patch(tab) } : tab)),
      ),
    [setTabs],
  );
  const log = useCallback(
    (id: string, entries: LogEntry[]) =>
      patchTab(id, (tab) => ({ log: appendLog(tab.log, entries) })),
    [patchTab],
  );

  const dumpStructure = useMemo(
    () => dump.schema && structureFromDump(dump.schema, dump.fileName),
    [dump.schema, dump.fileName],
  );
  const structure: StructureReport | null =
    source === "dump" ? dumpStructure : schema;
  // MySQL dumps are queried in a local PostgreSQL, so their SQL is PostgreSQL SQL.
  const engine: SqlDialect =
    source === "dump"
      ? dumpDialect === "mysql"
        ? "postgres"
        : (dumpDialect ?? form.engine)
      : (connected?.engine ?? form.engine);
  const defaultSchema =
    engine === "postgres"
      ? "public"
      : engine === "mssql"
        ? "dbo"
        : engine === "sqlite"
          ? "main"
          : structure?.database;
  const sourceLabel =
    source === "dump"
      ? (dump.fileName ?? "")
      : connected
        ? connected.database + " @ " + connected.host + ":" + connected.port
        : "";

  /**
   * Runs SQL against the chosen source under the one-run-at-a-time lock. Returns the report,
   * or null when nothing ran, the run was stopped or a newer run replaced it.
   */
  const submit = useCallback(
    async (
      sql: string,
      tabId: string,
      record: boolean,
    ): Promise<QueryReport | null> => {
      if (run.current) return null;
      const connection = source === "database" ? connected : null;
      const dumpSource = source === "dump" ? dump.file : null;
      if (!connection && (!dumpSource || !dumpDialect)) {
        setError(
          source === "database"
            ? "Connect to a database to run SQL"
            : "Load a dump to run local SQL.",
        );
        return null;
      }
      if (!sql.trim()) {
        setError("Enter SQL before running a query");
        return null;
      }
      if (new TextEncoder().encode(sql).length > MAX_SQL_BYTES) {
        setError("SQL must contain between 1 and 196608 bytes");
        return null;
      }
      if (dumpSource && sql.includes("\0")) {
        setError("SQL may not contain a zero byte.");
        return null;
      }
      let local: LocalDumpSession | null = null;
      if (dumpSource && dumpDialect) {
        if (
          localDump.current?.file !== dumpSource ||
          localDump.current.dialect !== dumpDialect
        ) {
          localDump.current?.close();
          localDump.current = new LocalDumpSession(dumpSource, dumpDialect);
        }
        local = localDump.current;
      }
      const operation = {
        id: editorId(),
        tab: tabId,
        controller: new AbortController(),
        local,
      };
      run.current = operation;
      setBusy(tabId);
      setError("");
      if (record) patchTab(tabId, () => ({ stopped: undefined }));
      try {
        const signal = operation.controller.signal;
        let report: QueryReport;
        if (local) {
          setImporting(!local.ready);
          report = await local.execute(sql, limit, signal, () =>
            setImporting(false),
          );
        } else if (connection) {
          const prefix = readOnly ? readOnlyPrefix(connection.engine) : null;
          report = await apiRequest("POST /dbf/native/query", {
            body: {
              connection: connectionBody(connection, readOnly),
              sql: (prefix ?? "") + sql,
              maxRows: limit,
            },
            signal,
          });
          // Hide the prefix: its own result and its share of the error position.
          if (prefix) {
            const [first, ...rest] = report.sets;
            report = {
              ...report,
              sets: first && !first.columns.length ? rest : report.sets,
              error:
                report.error &&
                report.error.position &&
                report.error.position > prefix.length
                  ? {
                      ...report.error,
                      position: report.error.position - prefix.length,
                    }
                  : report.error,
            };
          }
        } else return null;
        if (run.current !== operation || signal.aborted) return null;
        if (record)
          setHistory((value) =>
            [
              {
                id: operation.id,
                sql,
                label: sourceLabel,
                elapsed: report.elapsedMs,
                failed: !!report.error,
                at: Date.now(),
              },
              ...value.filter((item) => item.sql !== sql),
            ].slice(0, 50),
          );
        return report;
      } catch (e) {
        if (run.current !== operation) return null;
        if (operation.controller.signal.aborted) {
          patchTab(tabId, () => ({ stopped: source }));
          log(tabId, [
            {
              id: editorId(),
              at: Date.now(),
              level: "warning",
              text:
                source === "dump"
                  ? "Local query stopped. The dump will reload on the next run."
                  : "Request stopped. Check the database before repeating writes.",
            },
          ]);
        } else setError(errorMessage(e));
        return null;
      } finally {
        if (run.current === operation) {
          run.current = null;
          setBusy(null);
          setImporting(false);
        }
      }
    },
    [
      connected,
      dump.file,
      dumpDialect,
      limit,
      readOnly,
      source,
      sourceLabel,
      setHistory,
      patchTab,
      log,
    ],
  );

  /** Refuses writes on a read-only connection and asks before statements that are hard to undo. */
  const allowed = useCallback(
    (sql: string, tabId: string): boolean => {
      if (source !== "database") return true;
      const risks = scriptRisks(sql, engine);
      if (readOnly && risks.length) {
        const first = risks[0];
        setError("");
        log(tabId, [
          {
            id: editorId(),
            at: Date.now(),
            level: "error",
            text: "Read-only connection: statement {0} changes data or structure: {1}",
            args: [first.index, first.preview],
          },
        ]);
        setView("messages");
        return false;
      }
      const dangers = risks.filter((risk) => risk.danger);
      if (!dangers.length) return true;
      const lines = dangers.map(
        (risk) =>
          "• " +
          translate(DANGER_TEXT[risk.danger as Danger], [risk.index]) +
          "\n   " +
          risk.preview,
      );
      return window.confirm(
        translate("These statements are hard to undo:") +
          "\n\n" +
          lines.join("\n") +
          "\n\n" +
          translate("Run them anyway?"),
      );
    },
    [engine, log, readOnly, setView, source],
  );

  const execute = useCallback(
    async (sql: string, tabId: string, from = 0) => {
      if (run.current) return;
      if (!allowed(sql, tabId)) return;
      editor.current?.markError(null);
      patchTab(tabId, () => ({ report: undefined, connection: sourceLabel }));
      setEditSessions(
        ({ [tabId]: _dropped, ...rest }) => (void _dropped, rest),
      );
      setEditMessage("");
      setView(0);
      const report = await submit(sql, tabId, true);
      if (!report) return;
      patchTab(tabId, (tab) => ({
        report,
        ran: sql,
        ranFrom: from,
        connection: sourceLabel,
        log: appendLog(tab.log, runLog(report, sql, editorId)),
      }));
      if (report.error) {
        setView("messages");
        // PostgreSQL reports a 1-based character position in the submitted text.
        if (report.error.position && tabId === active)
          editor.current?.markError(from + report.error.position - 1);
      } else if (!report.sets.some((set) => set.columns.length))
        setView("messages");
    },
    [active, allowed, patchTab, setView, sourceLabel, submit],
  );

  const explain = useCallback(
    async (analyze: boolean) => {
      if (run.current || !editor.current) return;
      const { sql } = editor.current.getRunnable();
      if (!sql.trim()) return setError("Enter SQL before running a query");
      if (
        explainRuns(engine, analyze) &&
        readOnly &&
        source === "database" &&
        scriptRisks(sql, engine).length
      )
        return void allowed(sql, current.id);
      if (
        explainRuns(engine, analyze) &&
        !/^\s*(SELECT|WITH|VALUES|TABLE)\b/i.test(sql) &&
        !window.confirm(
          translate(
            "To measure the plan, the statement is run and its changes are kept. Continue?",
          ),
        )
      )
        return;
      const tabId = current.id;
      const report = await submit(
        explainSql(engine, sql, analyze),
        tabId,
        false,
      );
      if (!report) return;
      const plan = report.error ? null : parsePlan(engine, report, analyze);
      patchTab(tabId, (tab) => ({
        plan: plan ?? tab.plan,
        log: appendLog(
          tab.log,
          report.error
            ? runLog(report, sql, editorId)
            : [
                {
                  id: editorId(),
                  at: Date.now(),
                  level: plan ? "info" : "warning",
                  text: plan
                    ? "Plan ready in {0} ms"
                    : "The server returned no plan.",
                  args: [report.elapsedMs],
                  sql,
                },
              ],
        ),
      }));
      setView(plan ? "plan" : "messages");
    },
    [allowed, current.id, engine, patchTab, readOnly, setView, source, submit],
  );

  const runCommand = (command: EditorCommand) => {
    const handle = editor.current;
    if (!handle) return;
    if (command === "format") {
      void handle
        .format()
        .catch(() =>
          setError(
            "The SQL could not be formatted. Check it for syntax errors.",
          ),
        );
      return;
    }
    if (command === "explain") return void explain(false);
    if (!canRun || running || connecting) return;
    if (command === "script")
      return void execute(handle.getScript(), current.id, 0);
    const { sql, from } = handle.getRunnable();
    void execute(sql, current.id, from);
  };

  const updateSql = useCallback(
    (id: string, sql: string) =>
      setTabs((value) =>
        value.map((tab) => (tab.id === id ? { ...tab, sql } : tab)),
      ),
    [setTabs],
  );
  const closeTab = (id: string) => {
    if (run.current?.tab === id) stop();
    const next = tabs.filter((tab) => tab.id !== id);
    if (!next.length) next.push(makeTab(++sequence.current));
    setTabs(next);
    setEditSessions(({ [id]: _dropped, ...rest }) => (void _dropped, rest));
    if (active === id) {
      const index = tabs.findIndex((tab) => tab.id === id);
      setActive(next[Math.min(index, next.length - 1)].id);
      setView(0);
    }
  };
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(
    null,
  );
  const finishRename = () => {
    if (renaming)
      patchTab(renaming.id, () => ({
        name: renaming.name.trim() || undefined,
      }));
    setRenaming(null);
  };
  const saveProfile = () => {
    // The stored form, so the same file or server is found again instead of saved twice.
    const connection = safeConnection(form);
    if (!connection) return;
    const label =
      connection.engine === "sqlite"
        ? (connection.fileName ?? "")
        : form.database + " @ " + form.host + ":" + form.port;
    const existing = profiles.find(
      (p) => JSON.stringify(p.connection) === JSON.stringify(connection),
    );
    const profile: ConnectionProfile = {
      id: existing?.id ?? editorId(),
      label,
      connection,
      ...(readOnly ? { readOnly: true } : {}),
    };
    const next = [
      profile,
      ...profiles.filter((p) => p.id !== profile.id),
    ].slice(0, 30);
    setProfiles(next);
    saveConnections(next);
  };
  const deleteProfile = (id: string) => {
    const next = profiles.filter((p) => p.id !== id);
    setProfiles(next);
    saveConnections(next);
  };
  const pickProfile = (profile: ConnectionProfile) => {
    setForm({ ...profile.connection, password: "" });
    setReadOnly(!!profile.readOnly);
    setConnectionError("");
    setConnectionOpen(true);
  };
  const openFile = async (input: File | undefined) => {
    if (!input) return;
    try {
      if (input.size > 2 * 1024 * 1024)
        throw new Error("Use a UTF-8 SQL file up to 2 MB.");
      const buffer = await input.arrayBuffer();
      if (isBinarySqlDump(new Uint8Array(buffer)))
        throw new Error("Use a UTF-8 SQL file up to 2 MB.");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      newTab(text, input.name);
      setError("");
    } catch {
      setError("Use a UTF-8 SQL file up to 2 MB.");
    }
  };

  const browse = useCallback(
    (object: StructureObject) => {
      if (!canRun || run.current) return;
      const path = objectPath(object);
      const tab = newTab(selectFrom(engine, path, limit), path.join("."));
      void execute(tab.sql, tab.id, 0);
    },
    [canRun, engine, execute, limit, newTab],
  );
  const renderTreeSelection = useCallback(
    (node: SchemaTreeNode) => {
      const object = node.object;
      if (!object) return null;
      const path = objectPath(object);
      const qualified = path
        .map((name) => quoteIdentifier(name, engine))
        .join(".");
      const column = node.kind === "column";
      return (
        <div className="sql-schema-selection">
          <code title={qualified}>
            {column ? quoteIdentifier(node.name, engine) : qualified}
          </code>
          <div>
            {column ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  editor.current?.insert(quoteIdentifier(node.name, engine))
                }
              >
                {translate("Insert column name")}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    newTab(selectFrom(engine, path, limit), path.join("."))
                  }
                >
                  {translate("Open query")}
                </Button>
                {canRun && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null || connecting}
                    aria-label={translate("Browse table {0}", [object.name])}
                    onClick={() => browse(object)}
                  >
                    <Play /> {translate("Browse rows")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => editor.current?.insert(qualified)}
                >
                  {translate("Insert name")}
                </Button>
              </>
            )}
          </div>
        </div>
      );
    },
    [browse, busy, canRun, connecting, engine, limit, newTab],
  );
  /** Opens a definition in a new tab: the engine's own text where it has one, else one written from the columns. */
  const showDefinition = useCallback(
    async (object: StructureObject) => {
      const template: TemplateObject = {
        kind: object.kind,
        path: objectPath(object),
        columns: object.columns,
      };
      const label = "DDL · " + object.name;
      const query = definitionQuery(engine, template);
      if (!query) return void newTab(createTableSql(engine, template), label);
      if (run.current) return;
      const report = await submit(query.sql, current.id, false);
      if (!report) return;
      const text = report.error
        ? null
        : report.sets[0]?.rows[query.cell[0]]?.[query.cell[1]];
      if (!text) {
        if (object.kind !== "view")
          return void newTab(createTableSql(engine, template), label);
        return setError(
          report.error?.message ?? "The server returned no definition.",
        );
      }
      newTab(
        (query.prefix ?? "") + text.trim() + (/;\s*$/.test(text) ? "" : ";"),
        label,
      );
    },
    [current.id, engine, newTab, submit],
  );
  const runInTab = useCallback(
    (sql: string, name: string) => {
      if (!canRun || run.current) return;
      const tab = newTab(sql, name);
      void execute(tab.sql, tab.id, 0);
    },
    [canRun, execute, newTab],
  );
  const treeMenuItems = (node: SchemaTreeNode): TreeMenuItem[] => {
    const object = node.object;
    if (!object) return [];
    const path = objectPath(object);
    const qualified = path
      .map((part) => quoteIdentifier(part, engine))
      .join(".");
    const template: TemplateObject = {
      kind: object.kind,
      path,
      columns: object.columns,
    };
    const blocked = !canRun || busy !== null || connecting;
    const copy = (text: string) =>
      void navigator.clipboard
        .writeText(text)
        .catch(() => setError("The text could not be copied."));
    if (node.kind === "column") {
      const column = quoteIdentifier(node.name, engine);
      return [
        {
          id: "insert",
          label: translate("Insert column name"),
          icon: <SquarePlus size={14} />,
          run: () => editor.current?.insert(column),
        },
        {
          id: "copy",
          label: translate("Copy name"),
          icon: <Copy size={14} />,
          run: () => copy(column),
        },
        {
          id: "values",
          label: translate("Most frequent values"),
          icon: <ListChecks size={14} />,
          disabled: blocked,
          separated: true,
          run: () =>
            runInTab(
              distinctValuesSql(engine, path, node.name, 100),
              object.name + "." + node.name,
            ),
        },
      ];
    }
    const table = object.kind === "table";
    const items: TreeMenuItem[] = [
      {
        id: "browse",
        label: translate("Browse rows"),
        icon: <Play size={14} />,
        disabled: blocked,
        run: () => browse(object),
      },
      {
        id: "count",
        label: translate("Count rows"),
        icon: <Hash size={14} />,
        disabled: blocked,
        run: () =>
          runInTab(
            countSql(engine, path),
            translate("Count") + " · " + object.name,
          ),
      },
      {
        id: "ddl",
        label: translate("Show DDL"),
        icon: <ScrollText size={14} />,
        disabled: !!definitionQuery(engine, template) && blocked,
        separated: true,
        run: () => void showDefinition(object),
      },
      {
        id: "select",
        label: translate("Generate SELECT"),
        icon: <Eye size={14} />,
        separated: true,
        run: () =>
          newTab(
            selectColumnsSql(engine, template, limit),
            "SELECT · " + object.name,
          ),
      },
    ];
    if (table && object.columns.length) {
      items.push(
        {
          id: "insert",
          label: translate("Generate INSERT"),
          icon: <SquarePlus size={14} />,
          run: () =>
            newTab(insertSql(engine, template), "INSERT · " + object.name),
        },
        {
          id: "update",
          label: translate("Generate UPDATE"),
          icon: <PencilLine size={14} />,
          run: () =>
            newTab(updateTemplate(engine, template), "UPDATE · " + object.name),
        },
      );
    }
    items.push(
      {
        id: "name",
        label: translate("Insert name"),
        icon: <SquarePlus size={14} />,
        separated: true,
        run: () => editor.current?.insert(qualified),
      },
      {
        id: "copy",
        label: translate("Copy name"),
        icon: <Copy size={14} />,
        run: () => copy(qualified),
      },
    );
    return items;
  };
  const chooseSource = (value: SqlExplorerSource) => {
    onExplorerChange({ source: value, panel: "schema" });
    setError("");
  };

  // Editing: a SELECT from one table, with its primary key in the result.
  const resultIndex = typeof view === "number" ? view : -1;
  const shownSet =
    resultIndex >= 0 ? current.report?.sets[resultIndex] : undefined;
  const target = current.ran ? editTarget(current.ran) : null;
  const editing = editSessions[current.id] ?? null;
  const editable =
    !!target &&
    !!shownSet?.columns.length &&
    new Set(shownSet.columns.map((c) => c.name)).size ===
      shownSet.columns.length;
  const startEdit = async () => {
    if (!target || !shownSet || run.current) return;
    setEditMessage("");
    const tabId = current.id;
    const setIndex = resultIndex;
    const object = findObject(structure, target.path, defaultSchema);
    const path = object ? [...objectPath(object)] : target.path;
    let keyNames =
      object?.columns.filter((c) => c.primary).map((c) => c.name) ?? [];
    if (!keyNames.length) {
      const report = await submit(primaryKeySql(engine, path), tabId, false);
      if (!report) return;
      if (report.error) return setEditMessage(report.error.message);
      keyNames = (report.sets.find((s) => s.columns.length)?.rows ?? []).map(
        (row) => row[0] ?? "",
      );
    }
    if (!keyNames.length)
      return setEditMessage(
        translate("Editing needs a primary key on {0}.", [path.join(".")]),
      );
    // A key or edited column must be the table column itself: an alias such as
    // `parent_id AS id` would otherwise find (and change) another row.
    const index = (name: string) =>
      shownSet.columns.findIndex(
        (c) => sameName(c.name, name) && isPlainColumn(target, c.name),
      );
    const missing = keyNames.filter((name) => index(name) < 0);
    if (missing.length)
      return setEditMessage(
        translate("Add the primary key columns to the result to edit it: {0}", [
          missing.join(", "),
        ]),
      );
    const tableColumns = object
      ? object.columns.map((c) => c.name)
      : shownSet.columns.map((c) => c.name);
    const editableColumns = new Set(
      shownSet.columns.flatMap((c, i) =>
        isPlainColumn(target, c.name) &&
        tableColumns.some((name) => sameName(name, c.name))
          ? [i]
          : [],
      ),
    );
    setEditSessions((value) => ({
      ...value,
      [tabId]: {
        set: setIndex,
        path,
        keys: keyNames.map(index),
        editable: editableColumns,
        edits: new Map(),
      },
    }));
  };
  const stageEdit = (
    row: number,
    column: number,
    value: string | null | undefined,
  ) =>
    setEditSessions((sessions) => {
      const session = sessions[current.id];
      if (!session) return sessions;
      const edits = new Map(session.edits);
      const cells = new Map(edits.get(row) ?? []);
      if (
        value === undefined ||
        (shownSet && shownSet.rows[row]?.[column] === value)
      )
        cells.delete(column);
      else cells.set(column, value);
      if (cells.size) edits.set(row, cells);
      else edits.delete(row);
      return { ...sessions, [current.id]: { ...session, edits } };
    });
  const discardEdits = () =>
    setEditSessions((sessions) =>
      sessions[current.id]
        ? {
            ...sessions,
            [current.id]: { ...sessions[current.id], edits: new Map() },
          }
        : sessions,
    );
  const stopEdit = () => {
    setEditSessions(
      ({ [current.id]: _dropped, ...rest }) => (void _dropped, rest),
    );
    setEditMessage("");
  };
  const script =
    editing && shownSet && editing.set === resultIndex
      ? updateScript(
          engine,
          editing.path,
          shownSet,
          editing.keys,
          editing.edits,
        )
      : "";
  const applyChanges = async () => {
    if (!editing || !shownSet || !script) return;
    const tabId = current.id;
    const session = editing;
    setReview(null);
    const report = await submit(script, tabId, true);
    if (!report) return;
    const affected = report.sets
      .map((s) => s.affectedRows)
      .filter((n): n is string => n !== null);
    const unexpected = affected.filter((n) => n !== "1").length;
    patchTab(tabId, (tab) => ({
      report:
        report.error || !tab.report
          ? tab.report
          : {
              ...tab.report,
              sets: tab.report.sets.map((set, i) =>
                i === session.set ? applyEdits(set, session.edits) : set,
              ),
            },
      log: appendLog(tab.log, [
        ...runLog(report, script, editorId),
        ...(report.error
          ? []
          : [
              {
                id: editorId(),
                at: Date.now(),
                level: unexpected ? ("warning" as const) : ("info" as const),
                text: unexpected
                  ? "Changes saved, but {0} statements did not change exactly one row."
                  : "Changes saved: {0} rows updated.",
                args: [unexpected || session.edits.size],
              },
            ]),
      ]),
    }));
    if (report.error) {
      setEditMessage(report.error.message);
      setView("messages");
    } else {
      setEditSessions((sessions) => ({
        ...sessions,
        [tabId]: { ...session, edits: new Map() },
      }));
      setEditMessage("");
    }
  };

  const tabTitle = (tab: QueryTab) =>
    tab.name ?? translate("Query {0}", [tab.number]);
  const statusText =
    translate(importing ? "Importing dump" : "Running query") +
    (live ? " " + tabTitle(live) : "");
  const hint =
    source === "dump"
      ? translate(
          dumpDialect === "mysql"
            ? "Local queries on MySQL and MariaDB dumps use PostgreSQL syntax."
            : "Ctrl+Enter runs SQL on a temporary local copy of the dump.",
        )
      : translate(
          "Ctrl+Enter runs the statement at the cursor, Ctrl+Shift+Enter the whole script. Each run uses a new connection.",
        );
  const placeholder = (source === "database" || canRunDump) && (
    <div className="sql-results-placeholder">
      <Table2 size={26} />
      <p>{translate("Run a query to see results")}</p>
      <small>
        {translate(
          "Ctrl+Enter: statement at the cursor · Ctrl+Shift+Enter: whole script · Shift+Alt+F: format",
        )}
      </small>
    </div>
  );
  return (
    <section className="sql-workspace" aria-label={translate("SQL workspace")}>
      <header className="sql-workspace-heading">
        <div className="sql-title">
          <span className="sql-title-icon" aria-hidden="true">
            <Database size={17} />
          </span>
          <div>
            <h2>{translate("SQL editor")}</h2>
            <p className="workspace-description">
              {source === "dump" && dump.fileName
                ? dump.fileName
                : connected
                  ? connected.database + " @ " + connected.host
                  : translate("Write SQL, explore tables, inspect results.")}
            </p>
          </div>
        </div>
        <div
          className="sql-source-tabs"
          role="group"
          aria-label={translate("Source data")}
        >
          <button
            type="button"
            aria-pressed={source === "database"}
            onClick={() => chooseSource("database")}
          >
            <Database size={13} /> {translate("Database")}
          </button>
          <button
            type="button"
            aria-pressed={source === "dump"}
            onClick={() => chooseSource("dump")}
          >
            <FileCode2 size={13} /> {translate("SQL dump")}
          </button>
        </div>
        <div className="sql-connection-bar">
          <button
            type="button"
            className={
              "sql-connection-status" + (connected ? " is-connected" : "")
            }
            title={translate("Connection")}
            onClick={() => setConnectionOpen(true)}
          >
            {connected ? (
              <Check size={13} />
            ) : (
              <span className="workspace-status-dot" />
            )}
            <span>{translate(connected ? "Connected" : "Not connected")}</span>
            {connected && (
              <small>
                {connected.engine === "sqlite"
                  ? connectionLabel(connected)
                  : ENGINE_NAMES[connected.engine] +
                    " · " +
                    connected.database +
                    "@" +
                    connected.host}
              </small>
            )}
          </button>
          {source === "database" && (
            <Button
              size="sm"
              variant={readOnly ? "secondary" : "ghost"}
              className={"sql-read-only-toggle" + (readOnly ? " is-on" : "")}
              aria-pressed={readOnly}
              title={translate(
                readOnly
                  ? "Read only: statements that change data are refused"
                  : "Changes allowed. Click to make this connection read only",
              )}
              onClick={() => setReadOnly((value) => !value)}
            >
              {readOnly ? <Lock /> : <LockOpen />}
              {translate(readOnly ? "Read only" : "Read/write")}
            </Button>
          )}
          {connected && (
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={connecting}
              aria-label={translate("Disconnect")}
              title={translate("Disconnect")}
              onClick={disconnect}
            >
              <Unplug />
            </Button>
          )}
        </div>
      </header>
      {error && (
        <p className="sql-error sql-workspace-error" role="alert">
          <span>{translate(error)}</span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={translate("Close")}
            onClick={() => setError("")}
          >
            <X />
          </Button>
        </p>
      )}
      {diagramOpen && connected && (
        <Suspense fallback={<p className="er-loading" role="status">{translate("Reading the database diagram\u2026")}</p>}>
          <ErDiagramPanel
            connection={connected}
            readOnly={readOnly}
            schemas={[...new Set(schema?.objects.map((o) => o.schema) ?? [])]}
            onClose={() => {
              returnFocus.current = true;
              setDiagramOpen(false);
            }}
            onOpenTable={(tableSchema, name) => {
              setDiagramOpen(false);
              newTab(selectFrom(engine, [tableSchema, name], limit), name);
            }}
          />
        </Suspense>
      )}
      <div
        className="sql-workspace-layout"
        style={{ "--sql-explorer": explorerWidth + "px" } as CSSProperties}
      >
        <aside className="sql-sidebar" aria-label={translate("Explorer")}>
          <div className="sql-schema-heading">
            <div role="group" aria-label={translate("Explorer")}>
              <button
                className={side === "schema" ? "is-active" : ""}
                onClick={() => setSide("schema")}
              >
                <Table2 size={12} />
                {translate("Schema")}
              </button>
              <button
                className={side === "history" ? "is-active" : ""}
                onClick={() => setSide("history")}
              >
                <Clock3 size={12} />
                {translate("History")}
              </button>
            </div>
            {source === "database" && connected && (
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={connecting}
                ref={diagramButton}
                aria-label={translate("Diagram")}
                title={translate("Diagram of the database: tables and their relations")}
                onClick={() => setDiagramOpen(true)}
              >
                <Waypoints size={14} />
              </Button>
            )}
            {source === "database" && connected && (
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={running || connecting}
                aria-label={translate("Refresh structure")}
                title={translate("Refresh structure")}
                onClick={() => void refresh()}
              >
                <RefreshCw
                  size={14}
                  className={connecting ? "animate-spin" : undefined}
                />
              </Button>
            )}
          </div>
          {source === "dump" && (
            <div className="sql-dump-controls" aria-busy={dump.busy}>
              <label>
                {translate("Format")}
                <select
                  value={dump.format}
                  disabled={dump.busy}
                  onChange={(event) =>
                    dump.chooseFormat(event.target.value as DumpFormat)
                  }
                >
                  <option value="auto">{translate("Automatic")}</option>
                  <option value="postgres">PostgreSQL</option>
                  <option value="mysql">MySQL / MariaDB</option>
                  <option value="sqlite">SQLite</option>
                </select>
              </label>
              <input
                type="file"
                ref={dumpFile}
                accept=".sql,.txt,text/plain,application/sql"
                className="hidden"
                aria-label={translate("Upload SQL dump")}
                disabled={dump.busy}
                onChange={(event) => {
                  dump.load(event.target.files?.[0]);
                  event.target.value = "";
                  setSide("schema");
                }}
              />
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={dump.busy}
                  onClick={() => dumpFile.current?.click()}
                >
                  <Upload /> {translate("Upload SQL dump")}
                </Button>
                {dump.fileName && (
                  <Button variant="ghost" size="sm" onClick={dump.clear}>
                    {translate(dump.busy ? "Cancel" : "Clear")}
                  </Button>
                )}
              </div>
              {dump.busy && (
                <p role="status">{translate("Reading SQL dump\u2026")}</p>
              )}
              {dump.error && (
                <p role="alert" className="text-destructive">
                  {translate(dump.error)}
                </p>
              )}
            </div>
          )}
          {side === "schema" ? (
            <div className="sql-object-tree">
              {structure ? (
                <DatabaseSchemaTree
                  key={JSON.stringify([
                    source,
                    structure.engine,
                    structure.database,
                  ])}
                  report={structure}
                  compact
                  renderSelection={renderTreeSelection}
                  onContextMenu={(node, at, opener) =>
                    setTreeMenu({ node, at, opener })
                  }
                />
              ) : source === "database" ? (
                <div className="sql-connect-empty">
                  <Plug size={22} />
                  <p>{translate("Connect to load database structure")}</p>
                  <Button onClick={() => setConnectionOpen(true)}>
                    <Plug /> {translate("Connect to a database")}
                  </Button>
                  {profiles.slice(0, 6).map((profile) => (
                    <button
                      key={profile.id}
                      type="button"
                      className="sql-profile-shortcut"
                      onClick={() => pickProfile(profile)}
                    >
                      <Database size={12} />
                      <span>{profile.label}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {structure?.truncated && (
                <p className="sql-notice">
                  {translate(
                    "The structure is partial because of the report size limit.",
                  )}
                </p>
              )}
            </div>
          ) : (
            <div className="sql-history">
              {history.map((item) => (
                <button
                  key={item.id}
                  onClick={() => newTab(item.sql)}
                  title={item.sql.slice(0, 2000)}
                >
                  {item.failed ? (
                    <XCircle size={13} className="text-destructive" />
                  ) : (
                    <FileCode2 size={13} />
                  )}
                  <span>
                    {item.sql.slice(0, 160)}
                    <small>
                      {item.label} · {item.elapsed} ms
                    </small>
                  </span>
                </button>
              ))}
              {!history.length && (
                <p className="sql-sidebar-hint">
                  {translate("Query history appears here")}
                </p>
              )}
            </div>
          )}
        </aside>
        <div
          className="sql-splitter is-vertical"
          aria-label={translate("Resize the explorer")}
          {...explorerSplit}
        />
        <div
          className="sql-editor-main"
          style={{ "--sql-editor": editorHeight + "px" } as CSSProperties}
        >
          <div
            className="sql-tab-bar"
            role="tablist"
            aria-label={translate("Query tabs")}
          >
            {tabs.map((tab) => (
              <div
                className={
                  "sql-query-tab " + (current.id === tab.id ? "is-active" : "")
                }
                key={tab.id}
              >
                <button
                  role="tab"
                  aria-selected={current.id === tab.id}
                  aria-controls="sql-query-panel"
                  id={"sql-tab-" + tab.id}
                  title={translate("Double-click to rename")}
                  onClick={() => {
                    if (tab.id !== current.id) setView(0);
                    setActive(tab.id);
                  }}
                  onDoubleClick={() =>
                    setRenaming({ id: tab.id, name: tabTitle(tab) })
                  }
                  onAuxClick={(event) => {
                    if (event.button === 1) closeTab(tab.id);
                  }}
                >
                  <FileCode2 size={13} />
                  {renaming?.id === tab.id ? (
                    <input
                      autoFocus
                      className="sql-tab-rename"
                      aria-label={translate("Tab name")}
                      value={renaming.name}
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) =>
                        setRenaming({ id: tab.id, name: event.target.value })
                      }
                      onBlur={finishRename}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Enter") finishRename();
                        if (event.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                    <span>{tabTitle(tab)}</span>
                  )}
                  {busy === tab.id && (
                    <Loader2 size={12} className="animate-spin" />
                  )}
                  {!!editSessions[tab.id]?.edits.size && (
                    <span
                      className="sql-tab-dot"
                      aria-label={translate("Unsaved changes")}
                    />
                  )}
                </button>
                <button
                  aria-label={translate("Close query {0}", [tabTitle(tab)])}
                  onClick={() => closeTab(tab.id)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={translate("New query")}
              title={translate("New query")}
              onClick={() => newTab()}
            >
              <Plus />
            </Button>
          </div>
          <div className="sql-query-toolbar">
            <Button
              disabled={!canRun || running || connecting}
              title={translate(
                "Run the selection or the statement at the cursor",
              )}
              onClick={() => runCommand("run")}
            >
              <Play />
              {translate("Run")}
              <kbd>Ctrl ↵</kbd>
            </Button>
            <Button
              variant="outline"
              disabled={!canRun || running || connecting}
              title={translate("Run the whole script") + " (Ctrl+Shift+Enter)"}
              onClick={() => runCommand("script")}
            >
              <FastForward />
              {translate("Run script")}
            </Button>
            {running && (
              <Button variant="destructive" onClick={stop}>
                <Square />
                {translate("Stop")}
              </Button>
            )}
            <span className="sql-toolbar-divider" />
            <Button
              variant="ghost"
              disabled={!canRun || running || connecting}
              title={
                translate(
                  engine === "mssql"
                    ? "Show the plan; SQL Server runs the statement to get it"
                    : "Show the estimated plan without running the statement",
                ) + " (Ctrl+Alt+E)"
              }
              onClick={() => void explain(false)}
            >
              <Network />
              {translate("Explain")}
            </Button>
            {canAnalyze(engine) && engine !== "mssql" && (
              <Button
                variant="ghost"
                disabled={!canRun || running || connecting}
                title={translate("Run the statement and measure each step")}
                onClick={() => void explain(true)}
              >
                <Gauge />
                {translate("Explain analyze")}
              </Button>
            )}
            <Button
              variant="ghost"
              title={translate("Format SQL") + " (Shift+Alt+F)"}
              onClick={() => runCommand("format")}
            >
              <AlignLeft />
              {translate("Format")}
            </Button>
            <span className="sql-toolbar-spacer" />
            <label>
              {translate("Row limit")}
              <select
                aria-label={translate("Row limit")}
                value={limit}
                disabled={running}
                onChange={(e) => setLimit(Number(e.target.value))}
              >
                <option>100</option>
                <option>500</option>
                <option>1000</option>
                <option>5000</option>
              </select>
            </label>
            <input
              type="file"
              ref={file}
              accept=".sql,.txt"
              className="hidden"
              aria-label={translate("Open SQL file")}
              onChange={(e) => {
                void openFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={translate("Open SQL file")}
              title={translate("Open SQL file")}
              onClick={() => file.current?.click()}
            >
              <FolderOpen />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={translate("Save SQL file")}
              title={translate("Save SQL file")}
              onClick={() =>
                downloadText(
                  (
                    current.name?.replace(/[<>:"/\\|?*]/g, "_") ??
                    "query-" + current.number
                  ).replace(/\.sql$/i, "") + ".sql",
                  current.sql,
                  "application/sql;charset=utf-8",
                )
              }
            >
              <Save />
            </Button>
          </div>
          <div
            role="tabpanel"
            id="sql-query-panel"
            className="sql-query-panel"
            aria-labelledby={"sql-tab-" + current.id}
          >
            <SqlCodeEditor
              ref={editor}
              tabId={current.id}
              code={current.sql}
              tabIds={tabs.map((tab) => tab.id).join("|")}
              engine={engine}
              schema={structure}
              hint={hint}
              onChange={updateSql}
              onCommand={runCommand}
            />
          </div>
          <div
            className="sql-splitter is-horizontal"
            aria-label={translate("Resize the editor")}
            {...editorSplit}
          />
          <SqlResultsPanel
            tab={current}
            view={view}
            onView={setView}
            running={running}
            status={statusText}
            placeholder={placeholder}
            editing={editing}
            editable={editable}
            readOnly={readOnly && source === "database"}
            editMessage={editMessage}
            onStartEdit={() => void startEdit()}
            onStopEdit={stopEdit}
            onEdit={stageEdit}
            onDiscard={discardEdits}
            onReview={() => setReview(script)}
          />
        </div>
      </div>
      <SqlConnectionDialog
        open={connectionOpen}
        form={form}
        profiles={profiles}
        databases={databases}
        connecting={connecting}
        error={connectionError}
        onChange={change}
        onConnect={() => void connect()}
        onLoadDatabases={() => void connect(true)}
        onSaveProfile={saveProfile}
        onDeleteProfile={deleteProfile}
        onPickProfile={pickProfile}
        readOnly={readOnly}
        onReadOnlyChange={setReadOnly}
        onClose={() => {
          metadata.current?.abort();
          setConnectionOpen(false);
        }}
      />
      {treeMenu && (
        <SqlTreeMenu
          title={treeMenu.node.name}
          at={treeMenu.at}
          opener={treeMenu.opener}
          items={treeMenuItems(treeMenu.node)}
          onClose={() => setTreeMenu(null)}
        />
      )}
      <dialog
        ref={reviewDialog}
        className="sql-value-dialog sql-review-dialog"
        onClose={() => setReview(null)}
      >
        <div>
          <strong>{translate("Review changes")}</strong>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={translate("Close")}
            onClick={() => setReview(null)}
          >
            <X />
          </Button>
        </div>
        <p className="sql-sidebar-hint">
          {translate(
            "These statements run in one transaction. If one fails, none of the changes are kept.",
          )}
        </p>
        <textarea
          aria-label={translate("SQL to apply")}
          readOnly
          value={review ?? ""}
          spellCheck={false}
        />
        <div className="sql-value-actions">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              const text = review ?? "";
              setReview(null);
              newTab(text, translate("Changes"));
            }}
          >
            <FileCode2 /> {translate("Open in new tab")}
          </Button>
          <span className="sql-toolbar-spacer" />
          <Button variant="ghost" size="sm" onClick={() => setReview(null)}>
            {translate("Cancel")}
          </Button>
          <Button
            size="sm"
            disabled={running}
            onClick={() => void applyChanges()}
          >
            <Check /> {translate("Apply changes")}
          </Button>
        </div>
      </dialog>
    </section>
  );
}
