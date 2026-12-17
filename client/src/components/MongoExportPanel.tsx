import {useSessionState} from '@/state/hooks';
import { translate } from '@/i18n';
import { useContext, useEffect, useState } from "react";
import { PlanVisibleContext } from "@/lib/planVisibility";
import { Download, Loader2 } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { MongoPlanTables } from "./MongoPlanTables";
import { MongoImportForm } from "./MongoImportForm";
import { useMongoPlan, useMongoScript } from "@/hooks/useMongoExport";
import { errorMessage } from "@/lib/errors";
import type {
    DbfRelationshipGraph,
    MongoExportPlan,
    MysqlColumnOverride,
    MysqlExportOptions,
    MysqlPlanOverrides,
    MysqlTableOverride,
    MysqlWriteMode,
} from "@/api/api.types";

const DEFAULT_OPTIONS: MysqlExportOptions = {
    database: '',
    includeData: true,
    foreignKeys: true,
    writeMode: 'replace',
    syncDeletes: false,
    keepDeleted: true,
    indexes: true,
    emptyStringsAsNull: false,
    orphansAsNull: false,
    overrides: {},
}

type Toggle = 'includeData' | 'foreignKeys' | 'indexes' | 'keepDeleted' | 'emptyStringsAsNull' | 'orphansAsNull'

const TOGGLES: ReadonlyArray<{ key: Toggle; label: string; title?: string }> = [
    { key: 'includeData', get label() { return translate("Include data") } },
    { key: 'foreignKeys', get label() { return translate("Index references") }, get title() { return translate("Validated relationships get a child-field index for fast $lookup") } },
    { key: 'indexes', get label() { return translate("Create indexes from .CDX") } },
    { key: 'keepDeleted', get label() { return translate("Keep deleted records in <collection>_deleted") }, get title() { return translate("Otherwise, source records marked as deleted (*) are skipped") } },
    { key: 'emptyStringsAsNull', get label() { return translate("Empty text → null instead of ''") } },
    {
        key: 'orphansAsNull',
        get label() { return translate("Unmatched values → null") },
        get title() { return translate("References missing from the parent table (such as 0 or a deleted record) become null, so the relationship can be created. Otherwise the relationship is skipped.") },
    },
]

const WRITE_MODES: ReadonlyArray<{ value: MysqlWriteMode; label: string; hint: string }> = [
    { value: 'replace', get label() { return translate("Replace collections") }, get hint() { return translate("Existing collections with the same names are deleted and recreated.") } },
    { value: 'append', get label() { return translate("Append documents") }, get hint() { return translate("Documents are added to existing collections; duplicate _id values cause an error.") } },
    {
        value: 'sync',
        get label() { return translate("Synchronize (new and changed)") },
        get hint() { return translate("Repeat while the old system is running: replace documents by _id, add new ones and keep the rest. Collections without a primary-key _id are reloaded.") },
    },
]

const DATABASE_PATTERN = /^[A-Za-z0-9_]{0,64}$/

interface MongoExportPanelProps {
    readonly sessionId: string
    /** Passed so the plan is rebuilt whenever relationships change. */
    readonly graph: DbfRelationshipGraph
}

export function MongoExportPanel({ sessionId, graph }: MongoExportPanelProps) {
    const [options, setOptions] = useSessionState<MysqlExportOptions>(`files.import.${sessionId}.mongo.options`, DEFAULT_OPTIONS)
    const planVisible = useContext(PlanVisibleContext)
    const { mutate: loadPlan, state: planState } = useMongoPlan()
    const script = useMongoScript()
    // The last plan stays on screen while the next one is built, so editing does not make the tables jump.
    const [plan, setPlan] = useState<MongoExportPlan | null>(null)

    // Everything but the database name and "delete gone documents" changes the plan or its data check.
    const { foreignKeys, emptyStringsAsNull, orphansAsNull, includeData, overrides, writeMode, keepDeleted, indexes } = options
    useEffect(() => {
        if (!planVisible) return
        let current = true
        loadPlan({ sessionId, options: { ...DEFAULT_OPTIONS, foreignKeys, emptyStringsAsNull, orphansAsNull, includeData, overrides, writeMode, keepDeleted, indexes } })
            .then((p) => { if (current) setPlan(p) })
            .catch(() => { /* surfaced via planState */ })
        return () => { current = false }
    }, [sessionId, graph, foreignKeys, emptyStringsAsNull, orphansAsNull, includeData, overrides, writeMode, keepDeleted, indexes, loadPlan, planVisible])

    const setOverrides = (update: (o: MysqlPlanOverrides) => MysqlPlanOverrides) =>
        setOptions((o) => ({ ...o, overrides: update(o.overrides) }))

    const editTable = (fileName: string, patch: MysqlTableOverride) =>
        setOverrides((o) => ({ ...o, [fileName]: { ...o[fileName], ...patch } }))

    const editColumn = (fileName: string, dbfField: string, patch: MysqlColumnOverride) =>
        setOverrides((o) => {
            const table = o[fileName] ?? {}
            const next: MysqlTableOverride = {
                ...table,
                columns: { ...table.columns, [dbfField]: { ...table.columns?.[dbfField], ...patch } },
                // A field that is no longer exported cannot stay the _id.
                ...(patch.exclude && table.primaryKey === dbfField ? { primaryKey: undefined } : {}),
            }
            return { ...o, [fileName]: next }
        })

    const databaseValid = DATABASE_PATTERN.test(options.database ?? '')
    const blockingIssues = plan?.quality.filter((q) => q.effect === 'fail').length ?? 0
    const fileName = `${options.database || "data_export"}.js`

    return (
        <section className="flex flex-col gap-4">
            <div className="flex flex-col gap-4 border p-4">
                <div className="flex flex-wrap items-end gap-4">
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="mongoDatabase" className="text-xs text-muted-foreground">{translate("Database name")}</Label>
                        <Input
                            id="mongoDatabase"
                            placeholder="legacy_db"
                            value={options.database ?? ''}
                            aria-invalid={!databaseValid}
                            onChange={(e) => setOptions((o) => ({ ...o, database: e.target.value }))}
                            className="w-56"
                        />
                    </div>
                    <div className="flex flex-col gap-1.5">
                        <Label className="text-xs text-muted-foreground">{translate("Existing collections")}</Label>
                        <Select
                            items={WRITE_MODES.map(({ value, label }) => ({ value, label }))}
                            value={options.writeMode}
                            onValueChange={(v) => v && setOptions((o) => ({ ...o, writeMode: v as MysqlWriteMode }))}
                        >
                            <SelectTrigger className="min-w-60">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {WRITE_MODES.map((m) => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="flex flex-wrap gap-x-5 gap-y-2 pb-2">
                        {TOGGLES.map(({ key, label, title }) => (
                            <label key={key} title={title} className="flex cursor-pointer items-center gap-2 text-xs">
                                <input
                                    type="checkbox"
                                    className="size-3.5 accent-primary"
                                    checked={options[key]}
                                    onChange={(e) => setOptions((o) => ({ ...o, [key]: e.target.checked }))}
                                />
                                {label}
                            </label>
                        ))}
                    </div>
                    <Button
                        className="ml-auto"
                        disabled={!databaseValid || script.isPending || !plan}
                        onClick={() => { void script.mutate({ sessionId, options }).catch(() => { /* surfaced via script.state */ }) }}
                    >
                        {script.isPending ? <Loader2 className="animate-spin" /> : <Download />}
                        {translate("Download")} {fileName}
                    </Button>
                </div>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
                    <span>{WRITE_MODES.find((m) => m.value === options.writeMode)?.hint}</span>
                    {options.writeMode === 'sync' && (
                        <label className="flex cursor-pointer items-center gap-2 text-foreground">
                            <input
                                type="checkbox"
                                className="size-3.5 accent-primary"
                                checked={options.syncDeletes}
                                disabled={!options.includeData}
                                onChange={(e) => setOptions((o) => ({ ...o, syncDeletes: e.target.checked }))}
                            />
                            {translate("Also delete MongoDB documents no longer in the source (deleted or removed by PACK in the old system)")}
                        </label>
                    )}
                </div>
                {!databaseValid && (
                    <p className="text-xs text-destructive">{translate("Database name: Latin letters, digits and _ only, up to 64 characters.")}</p>
                )}
                {script.state.status === 'error' && <p className="text-xs text-destructive">{errorMessage(script.state.error)}</p>}
                {blockingIssues > 0 && (
                    <p className="text-xs text-destructive">
                        {translate("The script can be downloaded, but MongoDB will stop on data issues (")}{blockingIssues}{translate(") — see Data quality below.")}
                    </p>
                )}
                <p className="text-xs text-muted-foreground">
                    {translate("Run:")} <code className="bg-muted px-1">mongosh "mongodb://localhost:27017" {fileName}</code>
                    {' '}{translate("or in MongoDB Compass: Mongosh tab,")} <code className="bg-muted px-1">load("{fileName}")</code>.
                    {!options.database && translate(" Without a database name, the script writes to the current mongosh database.")}
                </p>
            </div>

            <MongoImportForm sessionId={sessionId} options={options} databaseValid={databaseValid} blockingIssues={blockingIssues} />

            {planState.status === 'error' && (
                <p className="text-sm text-destructive">
                    {errorMessage(planState.error)}
                    {Object.keys(overrides).length > 0 && (
                        <Button variant="link" size="sm" onClick={() => setOptions((o) => ({ ...o, overrides: {} }))}>{translate("Reset changes")}</Button>
                    )}
                </p>
            )}
            {planState.status === 'pending' && (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" /> {plan ? translate("Updating plan…") : translate("Building plan and checking every record…")}
                </p>
            )}
            {plan && (
                <MongoPlanTables
                    plan={plan}
                    dataChecked={includeData}
                    overrides={overrides}
                    onTable={editTable}
                    onColumn={editColumn}
                    onReset={() => setOptions((o) => ({ ...o, overrides: {} }))}
                    syncMode={writeMode === 'sync'}
                />
            )}
        </section>
    )
}
