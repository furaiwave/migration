import {useSessionState,useHasSessionDraft} from '@/state/hooks';
import { useFileImportRecovery } from '@/hooks/useFileImportRecovery';
import { useImportActivity } from '@/lib/importActivity';
import { mergeImportStatus } from "@/lib/importStatus";
import { NativeSchemaInspector } from './NativeSchemaInspector';
import { isMissingImportJob, lostImportMessage } from '@/lib/importPolling';
import { useNativeSelection } from '@/lib/nativeTarget';
import { translate, getLanguage } from '@/i18n';
import { useEffect, useState } from "react";
import { CheckCircle2, DatabaseZap, Loader2, PlugZap, Square, XCircle } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { cancelImport, fetchImportStatus, useMysqlImport, useMysqlTestConnection } from "@/hooks/useMysqlExport";
import { errorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { plural } from "@/lib/plural";
import { formatDuration } from "@/lib/format";
import type { MysqlConnectionInput, MysqlExportOptions, MysqlImportResult, MysqlImportStatus, MysqlWriteMode } from "@/api/api.types";

const DEFAULT_CONNECTION: MysqlConnectionInput = {
    host: 'localhost',
    port: 3306,
    user: 'root',
    password: '',
}

const POLL_MS = 500

const EXISTING_TABLES: Readonly<Record<MysqlWriteMode, string>> = {
    get replace() { return translate("its tables with matching names will be replaced") },
    get append() { return translate("rows will be added to its existing tables") },
    get sync() { return translate("its tables will receive new and changed rows after checking against the plan") },
}

interface MysqlImportFormProps {
    readonly sessionId: string
    readonly options: MysqlExportOptions
    /** False while the database name in the export settings is invalid. */
    readonly databaseValid: boolean
    /** Data problems that would make MySQL reject rows; the import stays locked while there are any. */
    readonly blockingIssues: number
}

export function MysqlImportForm({ sessionId, options, databaseValid, blockingIssues }: MysqlImportFormProps) {
    const [connection, setConnection] = useSessionState<MysqlConnectionInput>(`files.import.${sessionId}.mysql.connection`, DEFAULT_CONNECTION)
    const test = useMysqlTestConnection()
    const runImport = useMysqlImport()
    // The import runs on the server; this is its latest known status, refreshed while it runs.
    const [job, setJob] = useSessionState<MysqlImportStatus | null>(`runtime.files.${sessionId}.mysql.job`, null)
    const [pollError, setPollError] = useState<Error | null>(null)
    const [cancelling, setCancelling] = useState(false)
    const running = job?.state === 'running'
    const recovery = useFileImportRecovery({
      sessionId,
      engine: 'mysql',
      job,
      load: fetchImportStatus,
      onRestore: setJob,
    });
    useImportActivity(recovery.restoring || runImport.isPending || !!running);

    useEffect(() => {
        if (!job || job.state !== 'running') return;
        let active = true;
        const timer = setTimeout(() => {
            void fetchImportStatus(job.jobId)
                .then(next => { if (active) { setJob(current => mergeImportStatus(current, next)); setPollError(null); } })
                .catch(err => {
                    if (!active) return;
                    if (isMissingImportJob(err)) {
                        setPollError(null);
                        setJob(current => mergeImportStatus(current, { ...job, state: 'failed', error: lostImportMessage() }));
                    } else {
                        setPollError(err instanceof Error ? err : new Error(String(err)));
                        setJob(current => mergeImportStatus(current, { ...job }));
                    }
                });
        }, POLL_MS);
        return () => { active = false; clearTimeout(timer); };
    }, [job, setJob]);

    const database = options.database ?? ''
    const canConnect = connection.host.trim() !== '' && connection.user.trim() !== '' && Number.isInteger(connection.port) && connection.port > 0 && connection.port <= 65535
    const busy = recovery.restoring || test.isPending || runImport.isPending || running
    useNativeSelection('mysql', (server) => { setConnection(c => ({ ...c, host: server.host, port: server.port, password: '' })); test.reset(); }, busy, useHasSessionDraft(`files.import.${sessionId}.mysql.connection`))
    const databaseExists = test.state.status === 'success' && test.state.data.databases.includes(database)

    const update = (patch: Partial<MysqlConnectionInput>) => {
        setConnection((c) => ({ ...c, ...patch }))
        // A changed connection invalidates the previous check.
        test.reset()
    }

    const onTest = () => { void test.mutate(connection).catch(() => { /* surfaced via test.state */ }) }
    const onImport = () => {
        setJob(null)
        setPollError(null)
        setCancelling(false)
        void runImport.mutate({ sessionId, options, connection })
            .then(setJob)
            .catch(() => { /* surfaced via runImport.state */ })
    }
    const onCancel = () => {
        setCancelling(true)
        if (job) void cancelImport(job.jobId).then(next => setJob(current => mergeImportStatus(current, next))).catch((err) => { setPollError(err instanceof Error ? err : new Error(String(err))); setCancelling(false) })
    }

    return (
        <div className="flex flex-col gap-4 border p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold">{translate("Direct import to MySQL")}</h3>
                <p className="text-xs text-muted-foreground">
                    {translate("Runs the SQL above on your server using the selected settings. A database name is required.")}
                </p>
            </div>

            <div className="flex flex-wrap items-end gap-4">
                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mysqlHost" className="text-xs text-muted-foreground">{translate("Host")}</Label>
                    <Input id="mysqlHost" value={connection.host} onChange={(e) => update({ host: e.target.value })} className="w-44" />
                </div>
                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mysqlPort" className="text-xs text-muted-foreground">{translate("Port")}</Label>
                    <Input
                        id="mysqlPort"
                        type="number"
                        min={1}
                        max={65535}
                        value={connection.port}
                        onChange={(e) => update({ port: Number(e.target.value) })}
                        className="w-24 tabular-nums"
                    />
                </div>
                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mysqlUser" className="text-xs text-muted-foreground">{translate("User")}</Label>
                    <Input id="mysqlUser" value={connection.user} onChange={(e) => update({ user: e.target.value })} className="w-36" autoComplete="username" />
                </div>
                <div className="flex flex-col gap-1.5">
                    <Label htmlFor="mysqlPassword" className="text-xs text-muted-foreground">{translate("Password")}</Label>
                    <Input
                        id="mysqlPassword"
                        type="password"
                        value={connection.password}
                        onChange={(e) => update({ password: e.target.value })}
                        className="w-44"
                        autoComplete="current-password"
                    />
                </div>
                <Button variant="outline" disabled={!canConnect || busy} onClick={onTest}>
                    {test.isPending ? <Loader2 className="animate-spin" /> : <PlugZap />}
                    {translate("Test connection")}
                </Button>
                <Button className="ml-auto" disabled={!canConnect || busy || !database || !databaseValid || blockingIssues > 0} onClick={onImport}>
                    {runImport.isPending ? <Loader2 className="animate-spin" /> : <DatabaseZap />}
                    {database ? translate("Import to {0}", [database]) : translate("Enter a database name above")}
                </Button>
            </div>

            <NativeSchemaInspector connection={{engine:'mysql',...connection,database:options.database}} disabled={!!busy || !databaseValid} />
            {blockingIssues > 0 && (
                <p className="text-xs text-destructive">
                    {translate("Import blocked: data issues (")}{blockingIssues}{translate(") would make MySQL reject rows and leave the database partly loaded. See Data quality below.")}
                </p>
            )}
            {test.state.status === 'success' && (
                <p className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="size-3.5" />
                    {translate("Connected to MySQL")} {test.state.data.serverVersion}.
                    {database && (databaseExists
                        ? translate(" Database \"{0}\" exists — {1}.", [database, EXISTING_TABLES[options.writeMode]])
                        : translate(" Database \"{0}\" will be created.", [database]))}
                </p>
            )}
            {test.state.status === 'error' && <p className="text-xs text-destructive">{errorMessage(test.state.error)}</p>}
            {recovery.restoring && (
              <p role="status" className="text-xs text-muted-foreground">{translate("Checking…")}</p>
            )}
      {recovery.error != null && (
        <p role="alert" className="text-xs text-destructive">{errorMessage(recovery.error)}</p>
      )}
      {recovery.missing && !job && (
        <p role="alert" className="text-xs text-destructive">{lostImportMessage()}</p>
      )}
      {runImport.isPending && (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" /> {translate("Checking data and connecting…")}
                </p>
            )}
            {runImport.state.status === 'error' && <p className="text-xs text-destructive">{errorMessage(runImport.state.error)}</p>}
            {job?.state === 'running' && <ImportProgress job={job} onCancel={onCancel} cancelling={cancelling} />}
            {pollError && <p className="text-xs text-destructive">{translate("Lost connection to the import:")} {errorMessage(pollError)} {translate("— retrying…")}</p>}
            {(job?.state === 'failed' || job?.state === 'cancelled') && (
                <p className="text-xs text-destructive">{job.error}</p>
            )}
            {job?.state === 'done' && job.result && <ImportResultTable result={job.result} />}
        </div>
    )
}

export function ProgressBar({ value, max }: { value: number; max: number }) {
    const percent = max > 0 ? Math.min(100, (value / max) * 100) : 0
    return (
        <div className="h-2 w-full overflow-hidden bg-muted" role="progressbar" aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-[image:var(--sunset)] transition-[width] duration-300" style={{ width: `${percent}%` }} />
        </div>
    )
}

function ImportProgress({ job, onCancel, cancelling }: { job: MysqlImportStatus; onCancel: () => void; cancelling: boolean }) {
    const p = job.progress
    // Rows give the truest picture; without data only the table count moves.
    const [done, total] = p.rowsTotal > 0 ? [p.rowsDone, p.rowsTotal] : [p.tableIndex, p.tableCount]
    const rate = p.elapsedMs > 0 ? p.rowsDone / (p.elapsedMs / 1000) : 0
    const remainingMs = rate > 0 && p.rowsTotal > p.rowsDone ? ((p.rowsTotal - p.rowsDone) / rate) * 1000 : null

    const stage =
        p.phase === 'foreign_keys' ? translate("Adding foreign keys · {0} of {1}", [p.foreignKeysDone, p.foreignKeysTotal])
        : p.phase === 'verifying' ? translate("Counting MySQL rows to verify…")
        : p.tableIndex === 0 ? translate("Starting…")
        : translate("Table {0} of {1} · {2}", [p.tableIndex, p.tableCount, p.table]) +
          (p.tableRows > 0 ? ` · ${p.tableRowsDone.toLocaleString(getLanguage())} / ${p.tableRows.toLocaleString(getLanguage())} ${plural(p.tableRows, translate("row (count)"), translate("rows (many)"), translate("rows (many)"))}` : '')

    return (
        <div className="flex flex-col gap-2 border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 font-medium">
                    <Loader2 className="size-3.5 animate-spin" /> {translate("Import to \"")}{job.database}" — {stage}
                </span>
                <Button variant="outline" size="sm" onClick={onCancel} disabled={cancelling}>
                    <Square /> {cancelling ? translate("Stopping…") : translate("Stop")}
                </Button>
            </div>
            <ProgressBar value={done} max={total} />
            {p.phase === 'tables' && p.tableRows > 0 && <ProgressBar value={p.tableRowsDone} max={p.tableRows} />}
            {p.phase === 'foreign_keys' && p.foreignKeysTotal > 0 && <ProgressBar value={p.foreignKeysDone} max={p.foreignKeysTotal} />}
            <p className="text-xs text-muted-foreground tabular-nums">
                {p.rowsTotal > 0 && translate("total {0} / {1} {2} · ", [p.rowsDone.toLocaleString(getLanguage()), p.rowsTotal.toLocaleString(getLanguage()), plural(p.rowsTotal, translate("row (count)"), translate("rows (many)"), translate("rows (many)"))])}
                {translate("elapsed")} {formatDuration(p.elapsedMs)}
                {rate > 0 && translate(" · {0} rows/s", [Math.round(rate).toLocaleString(getLanguage())])}
                {remainingMs !== null && translate(" · about {0} remaining", [formatDuration(remainingMs)])}
                {' · '}{translate("tables already imported remain after stopping")}
            </p>
        </div>
    )
}

type ResultRow = MysqlImportResult['tables'][number]

/** How a table's row count compares, read with the write mode in mind. */
function checkOf(t: ResultRow, result: MysqlImportResult): { ok: boolean; text: string } {
    if (t.importedRows === t.expectedRows) return { ok: true, get text() { return translate("matches") } }
    // A sync that keeps rows deleted in the old system leaves them in MySQL on purpose.
    if (result.writeMode === 'sync' && !result.syncDeletes && t.importedRows > t.expectedRows && !t.sync?.reloaded)
        return { ok: true, text: translate("+{0} retained (not in the source)", [(t.importedRows - t.expectedRows).toLocaleString(getLanguage())]) }
    // Appending adds to what the table held before.
    if (result.writeMode === 'append' && t.importedRows > t.expectedRows)
        return { ok: true, text: translate("+{0} already in table", [(t.importedRows - t.expectedRows).toLocaleString(getLanguage())]) }
    return { ok: false, get text() { return translate("mismatch") } }
}

function ImportResultTable({ result }: { result: MysqlImportResult }) {
    const checks = new Map(result.tables.map((t) => [t, checkOf(t, result)]))
    const allMatch = [...checks.values()].every((c) => c.ok)
    const sync = result.writeMode === 'sync'
    // With dozens of tables the ones that need attention go first.
    const rows = [...result.tables].sort((a, b) => Number(checks.get(a)!.ok) - Number(checks.get(b)!.ok))
    // Reloaded tables are rewritten as a whole, so their rows say nothing about what changed.
    const total = (key: 'inserted' | 'updated' | 'unchanged' | 'deleted') =>
        result.tables.reduce((n, t) => n + (t.role === 'table' && !t.sync?.reloaded ? t.sync?.[key] ?? 0 : 0), 0)
    const reloaded = result.tables.filter((t) => t.role === 'table' && t.sync?.reloaded).length

    return (
        <div className="flex flex-col gap-2">
            <p className={cn('flex items-center gap-2 text-xs', allMatch ? 'text-emerald-700 dark:text-emerald-300' : 'text-destructive')}>
                {allMatch ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />}
                {sync ? translate("Synchronization") : translate("Import")} {allMatch ? translate("completed") : translate("completed with row count mismatches")} — "{result.database}{translate("\" on MySQL")} {result.serverVersion},
                {' '}{translate("tables:")} {result.tables.length}{translate(", foreign keys:")} {result.foreignKeysCreated}{translate(", indexes:")} {result.indexesCreated}, {(result.durationMs / 1000).toFixed(1)} {translate("s.")}
                {sync && translate(" New: {0}, updated: {1}, unchanged: {2}", [total('inserted').toLocaleString(getLanguage()), total('updated').toLocaleString(getLanguage()), total('unchanged').toLocaleString(getLanguage())]) +
                    (result.syncDeletes ? translate(", deleted: {0}", [total('deleted').toLocaleString(getLanguage())]) : '') +
                    (reloaded > 0 ? translate("; tables without a primary key fully reloaded: {0}.", [reloaded]) : '.')}
            </p>
            <Table containerClassName="max-h-[50vh]">
                <TableHeader>
                    <TableRow>
                        <TableHead>{translate("Source file")}</TableHead>
                        <TableHead>{translate("MySQL table")}</TableHead>
                        <TableHead className="text-right">{translate("Source rows")}</TableHead>
                        <TableHead className="text-right">{translate("MySQL rows")}</TableHead>
                        {sync && <>
                            <TableHead className="text-right">{translate("New")}</TableHead>
                            <TableHead className="text-right">{translate("Updated")}</TableHead>
                            <TableHead className="text-right">{translate("Unchanged")}</TableHead>
                            <TableHead className="text-right">{translate("Deleted")}</TableHead>
                        </>}
                        <TableHead>{translate("Verification")}</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {rows.map((t) => {
                        const check = checks.get(t)!
                        return (
                            <TableRow key={t.table}>
                                <TableCell>{t.fileName}{t.role === 'deleted' && <span className="text-muted-foreground">  {translate("· deleted records")}</span>}</TableCell>
                                <TableCell className="font-medium">{result.database}.{t.table}</TableCell>
                                <TableCell className="text-right tabular-nums">{t.expectedRows.toLocaleString(getLanguage())}</TableCell>
                                <TableCell className="text-right tabular-nums">{t.importedRows.toLocaleString(getLanguage())}</TableCell>
                                {sync && (t.sync?.reloaded ? (
                                    <TableCell colSpan={4} className="text-right text-muted-foreground">
                                        {translate("reloaded:")} {t.sync.inserted.toLocaleString(getLanguage())} {plural(t.sync.inserted, translate("row (standalone)"), translate("rows (few)"), translate("rows (many)"))}
                                    </TableCell>
                                ) : <>
                                    <TableCell className="text-right tabular-nums">{(t.sync?.inserted ?? 0).toLocaleString(getLanguage())}</TableCell>
                                    <TableCell className="text-right tabular-nums">{(t.sync?.updated ?? 0).toLocaleString(getLanguage())}</TableCell>
                                    <TableCell className="text-right tabular-nums text-muted-foreground">{(t.sync?.unchanged ?? 0).toLocaleString(getLanguage())}</TableCell>
                                    <TableCell className="text-right tabular-nums">{result.syncDeletes ? (t.sync?.deleted ?? 0).toLocaleString(getLanguage()) : '—'}</TableCell>
                                </>)}
                                <TableCell className={check.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-destructive'}>
                                    {check.text}
                                </TableCell>
                            </TableRow>
                        )
                    })}
                </TableBody>
            </Table>
        </div>
    )
}
