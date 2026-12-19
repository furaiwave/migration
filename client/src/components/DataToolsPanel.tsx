import { useEffect, useRef, useState } from "react";
import { Download, Loader2, Play, ShieldCheck, Square } from "lucide-react";
import { apiRequest, dataToolsDownloadUrl } from "@/client/client";
import type {
  MigrationConnection,
  MigrationObject,
} from "@/api/migration.types";
import type {
  QualityReference,
  QualityRule,
  ToolsRequest,
  ToolStatus,
} from "@/api/data-tools.types";
import { translate as t, useLanguage } from "@/i18n";
import { useSessionFiles, useSessionState } from "@/state/hooks";
import { errorMessage } from "@/lib/errors";
import { downloadText } from "@/lib/sqlEditor";
import { Button } from "./ui/button";
type Operation = "integrity" | ToolsRequest["operation"];
const operations: { value: Operation; label: string }[] = [
  { value: "integrity", label: "File integrity" },
  { value: "schemaCompare", label: "Compare schemas" },
  { value: "reconcile", label: "Reconcile data" },
  { value: "export", label: "Export data" },
  { value: "quality", label: "Data quality" },
];
const initial = (): MigrationConnection => ({
  engine: "postgres",
  host: "127.0.0.1",
  port: 5432,
  user: "",
  password: "",
  database: "",
  encrypt: true,
  trustServerCertificate: false,
});
function ConnectionPanel({
  label,
  value,
  onChange,
  objects,
  onObjects,
  selected,
  onSelect,
  busy,
  table,
}: {
  label: string;
  value: MigrationConnection;
  onChange(value: MigrationConnection): void;
  objects: MigrationObject[];
  onObjects(value: MigrationObject[]): void;
  selected: string;
  onSelect(value: string): void;
  busy: boolean;
  table: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const change = (patch: Partial<MigrationConnection>) => {
    pending.current?.abort();
    pending.current = null;
    setLoading(false);
    setError("");
    onObjects([]);
    onSelect("");
    onChange({ ...value, ...patch });
  };
  const load = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError("");
    try {
      const result = await apiRequest("POST /dbf/migration/catalog", {
        body: value,
        signal: controller.signal,
      });
      if (pending.current === controller) {
        onObjects(result.objects);
        onSelect(result.objects[0]?.id ?? "");
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  };
  return (
    <fieldset
      disabled={busy}
      className="grid min-w-0 content-start gap-3 border bg-card p-4"
    >
      <legend className="px-2 text-sm font-semibold">{t(label)}</legend>
      <label className="grid gap-1 text-sm">
        {t("Database")}
        <select
          className="h-9 border bg-background px-2"
          value={value.engine}
          onChange={(e) => {
            const engine = e.target.value as MigrationConnection["engine"];
            change({
              engine,
              port: {
                postgres: 5432,
                mysql: 3306,
                mssql: 1433,
                mongo: 27017,
                redis: 6379,
                sqlite: 0, // not offered here: data tools work with servers
              }[engine],
              password: "",
              uri: "",
            });
          }}
        >
          {[
            ["postgres", "PostgreSQL"],
            ["mysql", "MySQL / MariaDB"],
            ["mssql", "SQL Server"],
            ["mongo", "MongoDB"],
            ["redis", "Redis"],
          ].map(([engine, label]) => (
            <option value={engine} key={engine}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {value.engine === "mongo" || value.engine === "redis" ? (
        <label className="grid gap-1 text-sm">
          URI
          <input
            className="h-9 border bg-background px-2"
            type="password"
            autoComplete="off"
            value={value.uri ?? ""}
            onChange={(e) => change({ uri: e.target.value })}
          />
        </label>
      ) : (
        <>
          <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
            <label className="grid gap-1 text-sm">
              {t("Host")}
              <input
                className="h-9 min-w-0 border bg-background px-2"
                autoComplete="off"
                value={value.host ?? ""}
                onChange={(e) => change({ host: e.target.value })}
              />
            </label>
            <label className="grid gap-1 text-sm">
              {t("Port")}
              <input
                className="h-9 min-w-0 border bg-background px-2"
                type="number"
                min="1"
                max="65535"
                value={value.port ?? ""}
                onChange={(e) => change({ port: Number(e.target.value) })}
              />
            </label>
          </div>
          <label className="grid gap-1 text-sm">
            {t("User")}
            <input
              className="h-9 border bg-background px-2"
              autoComplete="off"
              value={value.user ?? ""}
              onChange={(e) => change({ user: e.target.value })}
            />
          </label>
          <label className="grid gap-1 text-sm">
            {t("Password")}
            <input
              className="h-9 border bg-background px-2"
              type="password"
              autoComplete="off"
              value={value.password ?? ""}
              onChange={(e) => change({ password: e.target.value })}
            />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={!!value.encrypt}
              onChange={(e) => change({ encrypt: e.target.checked })}
            />
            TLS
          </label>
          {value.encrypt && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={!!value.trustServerCertificate}
                onChange={(e) =>
                  change({ trustServerCertificate: e.target.checked })
                }
              />
              {t("Trust server certificate")}
            </label>
          )}
        </>
      )}
      <label className="grid gap-1 text-sm">
        {t("Database name")}
        <input
          className="h-9 border bg-background px-2"
          value={value.database}
          onChange={(e) => change({ database: e.target.value })}
        />
      </label>
      {table && (
        <>
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => void load()}
          >
            {loading && <Loader2 className="animate-spin" />}
            {t("Load tables")}
          </Button>
          <label className="grid gap-1 text-sm">
            {t("Table")}
            <select
              className="h-9 min-w-0 border bg-background px-2"
              value={selected}
              onChange={(e) => onSelect(e.target.value)}
            >
              <option value="">{t("Select a table")}</option>
              {objects.map((o) => (
                <option key={o.id} value={o.id}>
                  {[o.schema, o.name].filter(Boolean).join(".")}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {t(error)}
        </p>
      )}
    </fieldset>
  );
}
function ResultPanel({ result }: { result: Record<string, unknown> }) {
  const sql = typeof result.sql === "string" ? result.sql : "";
  const entries = Object.entries(result).filter(
    ([key, value]) =>
      !["connector", "operation", "sql", "scope"].includes(key) &&
      ["number", "boolean"].includes(typeof value),
  );
  const issues = (
    Array.isArray(result.issues)
      ? result.issues
      : Array.isArray(result.samples)
        ? result.samples
        : Array.isArray(result.changes)
          ? result.changes
          : []
  ) as Record<string, unknown>[];
  return (
    <section
      className="grid min-w-0 gap-3 border bg-card p-4"
      aria-label={t("Findings")}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{t("Findings")}</h3>
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              downloadText(
                "data-report.json",
                JSON.stringify(result, null, 2),
                "application/json",
              )
            }
          >
            <Download />
            {t("Download report")}
          </Button>
          {sql && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                downloadText("schema-changes.sql", sql, "application/sql")
              }
            >
              <Download />
              {t("Download SQL")}
            </Button>
          )}
        </div>
      </div>
      <dl className="flex flex-wrap gap-5 text-sm">
        {entries.map(([key, value]) => (
          <div key={key}>
            <dt className="text-muted-foreground">
              {key.replace(/([A-Z])/g, " $1")}
            </dt>
            <dd className="font-mono">{String(value)}</dd>
          </div>
        ))}
      </dl>
      {Array.isArray(result.warnings) &&
        result.warnings.map((w, i) => (
          <p key={i} className="text-sm text-muted-foreground">
            {String(w)}
          </p>
        ))}
      {typeof result.scope === "string" && (
        <p className="text-sm text-muted-foreground">{result.scope}</p>
      )}
      {!!issues.length && (
        <div className="max-h-96 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr>
                {[
                  "Issue",
                  "Table",
                  "Column",
                  "Primary key",
                  "Record",
                  "Offset",
                ].map((label) => (
                  <th className="border-b p-2" key={label}>
                    {t(label)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {issues.map((issue, i) => (
                <tr key={i}>
                  <td className="border-b p-2 font-mono">
                    {String(issue.code ?? issue.kind ?? "")}
                  </td>
                  <td className="break-all border-b p-2">
                    {String(issue.file ?? issue.table ?? "")}
                  </td>
                  <td className="break-all border-b p-2">
                    {String(
                      issue.field ??
                        issue.column ??
                        (Array.isArray(issue.columns)
                          ? issue.columns.join(", ")
                          : ""),
                    )}
                  </td>
                  <td className="max-w-64 break-all border-b p-2 font-mono">
                    {String(issue.key ?? "")}
                  </td>
                  <td className="border-b p-2">
                    {String(issue.record ?? issue.row ?? "")}
                  </td>
                  <td className="border-b p-2">{String(issue.offset ?? "")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {sql && (
        <pre className="max-h-96 overflow-auto border bg-muted p-3 text-xs">
          {sql}
        </pre>
      )}
      <details>
        <summary className="cursor-pointer text-sm">{t("Details")}</summary>
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all p-3 text-xs">
          {JSON.stringify(result, null, 2)}
        </pre>
      </details>
    </section>
  );
}
export default function DataToolsPanel() {
  useLanguage();
  const [operation, setOperation] = useSessionState<Operation>(
    "tools.operation",
    "integrity",
  );
  const [source, setSource] = useSessionState("tools.source", initial);
  const [target, setTarget] = useSessionState("tools.target", initial);
  const [sourceId, setSourceId] = useSessionState("tools.sourceId", "");
  const [targetId, setTargetId] = useSessionState("tools.targetId", "");
  const [sourceSchema, setSourceSchema] = useSessionState(
    "tools.sourceSchema",
    "",
  );
  const [targetSchema, setTargetSchema] = useSessionState(
    "tools.targetSchema",
    "",
  );
  const [keys, setKeys] = useSessionState<string[]>("tools.keys", []);
  const [format, setFormat] = useSessionState<"csv" | "parquet">(
    "tools.format",
    "parquet",
  );
  const [rulesText, setRulesText] = useSessionState("tools.rules", "[]");
  const [referencesText, setReferencesText] = useSessionState(
    "tools.references",
    "[]",
  );
  const [mappingText, setMappingText] = useSessionState("tools.mapping", "{}");
  const [files, setFiles] = useSessionFiles("tools.integrity");
  const [jobId, setJobId] = useSessionState("tools.jobId", "");
  const [objects, setObjects] = useState<MigrationObject[]>([]);
  const [targets, setTargets] = useState<MigrationObject[]>([]);
  const [job, setJob] = useState<ToolStatus | null>(null);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const request = useRef<AbortController | null>(null);
  const running = sending || job?.state === "running";
  const selected = objects.find((o) => o.id === sourceId);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!jobId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const status = await apiRequest("GET /dbf/tools/jobs/:id", {
          params: { id: jobId },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setJob(status);
        if (status.result) setResult(status.result);
        if (status.error) setError(status.error);
        if (status.state === "running")
          timer = setTimeout(() => void poll(), 750);
      } catch (error) {
        if (!controller.signal.aborted) {
          setError(errorMessage(error));
          setJobId("");
        }
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [jobId, setJobId]);
  const run = async () => {
    setSending(true);
    setError("");
    setResult(null);
    setJob(null);
    setJobId("");
    const controller = new AbortController();
    request.current = controller;
    try {
      if (operation === "integrity") {
        const body = new FormData();
        files.forEach((f) => body.append("files", f));
        setResult(
          await apiRequest("POST /dbf/tools/integrity", {
            body,
            signal: controller.signal,
          }),
        );
      } else {
        const input: ToolsRequest = {
          operation,
          source: { connection: source, objectId: sourceId },
          keys,
        };
        if (operation === "schemaCompare" || operation === "reconcile")
          input.target = { connection: target, objectId: targetId };
        if (operation === "schemaCompare") {
          input.sourceSchema = sourceSchema;
          input.targetSchema = targetSchema;
        }
        if (operation === "reconcile")
          input.mapping = JSON.parse(mappingText) as Record<string, string>;
        if (operation === "export") input.format = format;
        if (operation === "quality") {
          input.rules = JSON.parse(rulesText) as QualityRule[];
          const references = JSON.parse(referencesText) as {
            columns: string[];
            table: string;
            parentColumns: string[];
          }[];
          input.references = references.map((r) => ({
            columns: r.columns,
            parent: { connection: source, objectId: r.table },
            parentColumns: r.parentColumns,
          })) satisfies QualityReference[];
        }
        const status = await apiRequest("POST /dbf/tools/jobs", {
          body: { request: input },
          signal: controller.signal,
        });
        setJob(status);
        setJobId(status.id);
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(errorMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setSending(false);
      }
    }
  };
  const stop = async () => {
    request.current?.abort();
    setSending(false);
    if (job?.state === "running") {
      try {
        await apiRequest("DELETE /dbf/tools/jobs/:id", {
          params: { id: job.id },
        });
      } catch (error) {
        setError(errorMessage(error));
      }
    }
  };
  return (
    <section className="grid min-w-0 gap-4" aria-label={t("Data tools")}>
      <header className="workspace-intro">
        <div>
          <h2 className="flex items-center gap-2">
            <ShieldCheck />
            {t("Data tools")}
          </h2>
          <p className="workspace-description">
            {t("Inspect files, compare databases and export exact values.")}
          </p>
        </div>
      </header>
      <label className="grid max-w-sm gap-1 text-sm">
        {t("Operation")}
        <select
          className="h-10 border bg-background px-3"
          value={operation}
          disabled={running}
          onChange={(e) => {
            setOperation(e.target.value as Operation);
            setJob(null);
            setJobId("");
            setResult(null);
            setError("");
          }}
        >
          {operations.map((op) => (
            <option key={op.value} value={op.value}>
              {t(op.label)}
            </option>
          ))}
        </select>
      </label>
      {operation === "integrity" ? (
        <div className="grid gap-3 border border-dashed bg-card p-5">
          <p className="text-sm text-muted-foreground">
            {t(
              "Include matching DBF, FPT or DBT, and CDX files. Checks run before import.",
            )}
          </p>
          <input
            aria-label={t("File integrity")}
            type="file"
            accept=".dbf,.fpt,.dbt,.cdx"
            multiple
            disabled={running}
            onChange={(e) => {
              setFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <ul className="max-h-48 overflow-auto text-sm">
            {files.map((f, i) => (
              <li key={i} className="break-all">
                {f.name} · {f.size.toLocaleString()} B
              </li>
            ))}
          </ul>
          {!!files.length && (
            <Button
              size="sm"
              variant="outline"
              disabled={running}
              onClick={() => setFiles([])}
            >
              {t("Clear")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div
            className={
              "grid min-w-0 gap-4 " +
              (operation === "schemaCompare" || operation === "reconcile"
                ? "md:grid-cols-2"
                : "max-w-xl")
            }
          >
            <ConnectionPanel
              label="Source connection"
              value={source}
              onChange={setSource}
              objects={objects}
              onObjects={setObjects}
              selected={sourceId}
              onSelect={(value) => {
                setSourceId(value);
                setKeys([]);
              }}
              busy={running}
              table={operation !== "schemaCompare"}
            />
            {(operation === "schemaCompare" || operation === "reconcile") && (
              <ConnectionPanel
                label="Target connection"
                value={target}
                onChange={setTarget}
                objects={targets}
                onObjects={setTargets}
                selected={targetId}
                onSelect={setTargetId}
                busy={running}
                table={operation !== "schemaCompare"}
              />
            )}
          </div>
          {operation === "schemaCompare" && (
            <div className="grid gap-3 md:grid-cols-2">
              {[
                ["Source schema", sourceSchema, setSourceSchema],
                ["Target schema", targetSchema, setTargetSchema],
              ].map(([label, value, setter], i) => (
                <label key={i} className="grid gap-1 text-sm">
                  {t(label as string)}
                  <input
                    className="h-9 border bg-background px-2"
                    disabled={running}
                    value={value as string}
                    placeholder="public / dbo"
                    onChange={(e) =>
                      (setter as (value: string) => void)(e.target.value)
                    }
                  />
                </label>
              ))}
            </div>
          )}
          {(operation === "reconcile" || operation === "quality") && (
            <fieldset disabled={running} className="grid gap-2 border p-4">
              <legend className="px-2 text-sm">
                {t("Primary key columns")}
              </legend>
              {selected ? (
                <div className="flex flex-wrap gap-4">
                  {selected.columns.map((c) => (
                    <label
                      key={c.name}
                      className="flex items-center gap-2 text-sm"
                    >
                      <input
                        type="checkbox"
                        checked={keys.includes(c.name)}
                        onChange={(e) =>
                          setKeys((value) =>
                            e.target.checked
                              ? [...value, c.name]
                              : value.filter((k) => k !== c.name),
                          )
                        }
                      />
                      {c.name}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {keys.length ? keys.join(", ") : t("Load tables")}
                </p>
              )}
            </fieldset>
          )}
          {operation === "export" && (
            <label className="grid max-w-sm gap-1 text-sm">
              {t("Format")}
              <select
                className="h-9 border bg-background px-2"
                disabled={running}
                value={format}
                onChange={(e) => setFormat(e.target.value as "csv" | "parquet")}
              >
                <option value="csv">CSV</option>
                <option value="parquet">Parquet</option>
              </select>
              <span className="text-xs text-muted-foreground">
                {t(
                  "Exact numbers and dates retain their text representation. Parquet preserves native binary values.",
                )}
              </span>
            </label>
          )}
          {operation === "reconcile" && (
            <details className="border p-4">
              <summary>{t("Column mapping")}</summary>
              <p className="my-2 text-xs text-muted-foreground">
                {'{"source_column":"target_column"}'}
              </p>
              <textarea
                aria-label={t("Column mapping")}
                className="min-h-24 w-full border bg-background p-2 font-mono text-xs"
                disabled={running}
                value={mappingText}
                onChange={(e) => setMappingText(e.target.value)}
              />
            </details>
          )}
          {operation === "quality" && (
            <div className="grid gap-3">
              <details className="border p-4">
                <summary>{t("Destination rules")}</summary>
                <p className="my-2 break-all text-xs text-muted-foreground">
                  {
                    '[{"column":"amount","kind":"decimal","precision":12,"scale":2},{"column":"label","required":true,"maxLength":100}]'
                  }
                </p>
                <textarea
                  aria-label={t("Destination rules")}
                  className="min-h-32 w-full border bg-background p-2 font-mono text-xs"
                  disabled={running}
                  value={rulesText}
                  onChange={(e) => setRulesText(e.target.value)}
                />
              </details>
              <details className="border p-4">
                <summary>{t("Reference checks")}</summary>
                <p className="my-2 break-all text-xs text-muted-foreground">
                  {
                    '[{"columns":["parent_id"],"table":"parent-table-id","parentColumns":["id"]}]'
                  }
                </p>
                <textarea
                  aria-label={t("Reference checks")}
                  className="min-h-32 w-full border bg-background p-2 font-mono text-xs"
                  disabled={running}
                  value={referencesText}
                  onChange={(e) => setReferencesText(e.target.value)}
                />
                <ul className="max-h-40 overflow-auto text-xs">
                  {objects.map((o) => (
                    <li key={o.id} className="break-all">
                      {[o.schema, o.name].filter(Boolean).join(".")} · {o.id}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          )}
          <p className="text-sm text-muted-foreground">
            {t(
              "Checks never modify databases. Pause writes on both databases for a definitive comparison.",
            )}
          </p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={running || (operation === "integrity" && !files.length)}
          onClick={() => void run()}
        >
          <Play />
          {t(
            operation === "integrity"
              ? "Check integrity"
              : operation === "export"
                ? "Export data"
                : "Run check",
          )}
        </Button>
        {running && (
          <Button variant="destructive" onClick={() => void stop()}>
            <Square />
            {t("Stop")}
          </Button>
        )}
        {running && (
          <p role="status" className="flex items-center gap-2 text-sm">
            <Loader2 className="animate-spin" size={16} />
            {t("Processing…")}
            {job && (
              <>
                {" "}
                · {job.phase} · {job.rowsRead.toLocaleString()} {t("Rows read")}{" "}
                · {job.bytesRead.toLocaleString()} B
              </>
            )}
          </p>
        )}
        {job?.state === "done" && job.download && (
          <a
            className="inline-flex items-center gap-2 border px-3 py-2 text-sm"
            href={dataToolsDownloadUrl(job.id)}
            download
          >
            <Download size={16} />
            {t("Download export")}
          </a>
        )}
      </div>
      {job?.state === "cancelled" && (
        <p role="status">{t("Request stopped")}</p>
      )}
      {error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {t(error)}
        </p>
      )}
      {result && <ResultPanel result={result} />}
    </section>
  );
}
