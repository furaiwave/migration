import {useSessionState,useHasSessionDraft} from '@/state/hooks';
import { fileImportEngines } from '@/lib/fileImportJobs';
import { RedisImportPanel } from './RedisImportPanel';
import { activateNativeEngine, getNativeTarget, subscribeNativeTarget } from '@/lib/nativeTarget';
import { useEffect, useRef } from 'react';
import { SqlImportPanel } from './SqlImportPanel';
import { sqliteAvailable } from '@/lib/desktopBridge';
import { translate } from '@/i18n';
import { useState } from "react";
import { cn } from "@/lib/utils";
import { MysqlExportPanel } from "./MysqlExportPanel";
import { MongoExportPanel } from "./MongoExportPanel";
import type { DbfRelationshipGraph } from "@/api/api.types";
import { PlanVisibleContext } from "@/lib/planVisibility";

type Target = 'mysql' | 'mongo' | 'postgres' | 'mssql' | 'redis' | 'sqlite'

const TARGETS: ReadonlyArray<{ value: Target; label: string; description: string }> = [
    { value: 'redis', label: 'Redis', description: '' },
    { value: 'postgres', label: 'PostgreSQL', description: '' },
    { value: 'mssql', label: 'MSSQL', description: '' },
    { value: 'mysql', label: 'MySQL', get description() { return translate("Typed tables and foreign keys: .sql dump (CREATE TABLE, INSERT, FOREIGN KEY, utf8mb4) or direct import.") } },
    { value: 'mongo', label: 'MongoDB', get description() { return translate("Document collections with BSON types, primary-key _id and references: mongosh script or direct import.") } },
    { value: 'sqlite', label: 'SQLite', get description() { return translate("Tables with foreign keys in a SQLite file on this computer: an existing file or a new one.") } },
]
// SQLite files exist only in the desktop app.
const offered = () => TARGETS.filter(t => t.value !== 'sqlite' || sqliteAvailable())

// Per-browser convenience; storage may be unavailable, and then MySQL is shown first.
const KEY = 'dbf-inspector:export-target'

function savedTarget(sessionId: string): Target {
    const restored = fileImportEngines(sessionId).at(-1);
    if (restored) return restored;
    try {
        const value = localStorage.getItem(KEY);
        return offered().some(t => t.value === value) ? value as Target : 'mysql'
    } catch {
        return 'mysql'
    }
}

interface ExportPanelProps {
    readonly sessionId: string
    readonly graph: DbfRelationshipGraph
}

export function ExportPanel({ sessionId, graph }: ExportPanelProps) {
    const hasDraft=useHasSessionDraft("files.exportTarget");
    const [restoredTarget] = useState(() => fileImportEngines(sessionId).at(-1));
    const [target, setTarget] = useSessionState<Target>('files.exportTarget', () => savedTarget(sessionId))
    // A panel once opened stays mounted, so switching back keeps its edits and connection.
    const [opened, setOpened] = useState<ReadonlySet<Target>>(() => new Set([target, ...fileImportEngines(sessionId)]))

    useEffect(() => {
        if (restoredTarget) setTarget(restoredTarget);
    }, [restoredTarget, setTarget]);

    // Plans are built once this section is scrolled to (see planVisibility.ts).
    const sectionRef = useRef<HTMLElement>(null)
    const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
    useEffect(() => {
        const element = sectionRef.current
        if (visible || !element) return
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((e) => e.isIntersecting)) {
                setVisible(true)
                observer.disconnect()
            }
        }, { rootMargin: '200px' })
        observer.observe(element)
        return () => observer.disconnect()
    }, [visible])

    const choose = (next: Target) => {
        if (next !== 'sqlite') activateNativeEngine(next);
        setTarget(next)
        setOpened((s) => new Set(s).add(next))
        try { localStorage.setItem(KEY, next) } catch { /* storage unavailable */ }
    }

    useEffect(() => {
        const update = () => {
            if (fileImportEngines(sessionId).length) return;
            const next = getNativeTarget().active;
            if (next) { setTarget(next); setOpened(s => new Set(s).add(next)); }
        };
        if(!hasDraft) update(); return subscribeNativeTarget(update);
    }, [sessionId,hasDraft,setTarget]);

    return (
        <PlanVisibleContext.Provider value={visible}>
            <section ref={sectionRef} className="flex flex-col gap-4">
                <div className="workspace-target-heading">
                    <div className="flex flex-wrap items-center gap-3">
                        <h2 className="text-sm font-semibold">{translate("Export to")}</h2>
                        <select aria-label={translate("Database")} value={target} onChange={e => choose(e.target.value as Target)} className="h-10 min-w-44 border border-input bg-background px-3 text-sm">
                            {offered().map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                        </select>
                    </div>
                    <p className="text-xs text-muted-foreground">{TARGETS.find((t) => t.value === target)?.description}</p>
                </div>
                {opened.has('redis') && <div className={cn(target !== 'redis' && 'hidden')}><RedisImportPanel sessionId={sessionId} graph={graph} /></div>}
                {opened.has('mysql') && (
                    <div className={cn(target !== 'mysql' && 'hidden')}>
                        <MysqlExportPanel sessionId={sessionId} graph={graph} />
                    </div>
                )}
                {opened.has('mongo') && (
                    <div className={cn(target !== 'mongo' && 'hidden')}>
                        <MongoExportPanel sessionId={sessionId} graph={graph} />
                    </div>
                )}
                {(['postgres', 'mssql', 'sqlite'] as const).filter(d => opened.has(d)).map(d => <div key={d} className={cn(target !== d && 'hidden')}><SqlImportPanel dialect={d} sessionId={sessionId} graph={graph} /></div>)}
            </section>
        </PlanVisibleContext.Provider>
    )
}
