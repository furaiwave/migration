import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Loader2, Search, X } from 'lucide-react';
import { getLanguage, translate, useLanguage } from '@/i18n';
import { apiRequest } from '@/client/client';
import { errorMessage } from '@/lib/errors';
import { plural } from '@/lib/plural';
import { cn } from '@/lib/utils';
import { fieldCategory, type DbfFieldDescriptor, type DbfFilePreview, type DbfRowsQuery, type DbfRowsResult } from '@/api/api.types';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { FieldTypeBadge } from './FieldTypeBadge';

/**
 * The Data tab of a table. Only the rows on screen exist in the page; they are fetched in blocks
 * from the server, which also searches, sorts and filters by first letter over the whole table.
 */

const ROW = 30;
const HEADER = 34;
const BLOCK = 200;
const OVERSCAN = 10;
// Browsers stop growing an element at ~16-33 million pixels; past that the scrollbar is scaled.
const MAX_HEIGHT = 8_000_000;
const SEARCH_DELAY = 300;
const NUMBER_COLUMN = 72;

type Row = DbfRowsResult['rows'][number];
type Sort = { readonly column: string; readonly desc: boolean } | null;
type Filter = Omit<DbfRowsQuery, 'offset' | 'limit'>;

// Line breaks would otherwise collapse into spaces; show them, keep the row one line high.
const oneLine = (value: string): string => value.replace(/\r?\n/g, ' ↵ ');
const isDbfDate = (value: string): boolean => /^\d{8}$/.test(value);
// DBF stores dates as YYYYMMDD; show them the way MySQL will.
const formatDate = (value: string): string => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;

/** How one cell is shown: the text, its colour, and a tooltip where the text alone is not enough. */
function cellView(field: DbfFieldDescriptor, value: string | null): { text: string; className?: string; title?: string } {
    if (value === null) return { text: 'NULL', className: 'text-xs font-medium tracking-wide text-sky-700 dark:text-sky-300', get title() { return translate("NULL in Visual FoxPro — also NULL in MySQL") } };
    if (value === '') return { text: '∅', className: 'text-muted-foreground/50', get title() { return translate("Empty") } };
    if (value.startsWith('(memo:')) return { text: value, className: 'italic text-rose-700 dark:text-rose-300' };
    if (field.type === 'L') {
        return value === 'true'
            ? { get text() { return translate("✓ yes") }, className: 'text-emerald-700 dark:text-emerald-300' }
            : { get text() { return translate("✗ no") }, className: 'text-muted-foreground' };
    }
    if (field.type === 'D') {
        return isDbfDate(value)
            ? { text: formatDate(value) }
            : { text: value, className: 'text-amber-700 dark:text-amber-300', get title() { return translate("Invalid date — becomes NULL in MySQL") } };
    }
    if (field.type === 'Q') return { text: value, className: 'font-mono text-xs' };
    const long = value.length > 40 || /\n/.test(value);
    return { text: oneLine(value), title: long ? value : undefined };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function columnWidth(field: DbfFieldDescriptor): number {
    const header = field.name.length * 7.5 + 64;
    switch (fieldCategory(field.type)) {
        case 'boolean': return Math.max(72, header);
        case 'temporal': return Math.max(field.type === 'D' ? 104 : 168, header);
        case 'number': return Math.max(clamp(field.length * 9 + 24, 72, 160), header);
        case 'blob': return Math.max(220, header);
        default: return Math.max(clamp(field.length * 7.5 + 24, 80, 320), header);
    }
}

/** First-letter buckets make sense for words, not for numbers or dates. */
const hasWords = (field: DbfFieldDescriptor) => fieldCategory(field.type) === 'text' || field.type === 'M';

function useDebounced<T>(value: T, delay: number): T {
    const [debounced, setDebounced] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setDebounced(value), delay);
        return () => clearTimeout(timer);
    }, [value, delay]);
    return debounced;
}

interface Loaded {
    readonly key: string;
    readonly blocks: ReadonlyMap<number, readonly Row[]>;
    readonly total: number | null;
    readonly tableTotal: number | null;
    readonly letters: DbfRowsResult['letters'];
    readonly error: unknown;
}

const EMPTY: Loaded = { key: '', blocks: new Map(), total: null, tableTotal: null, letters: null, error: null };

/** Blocks of rows for one filter; changing the filter cancels what is still on its way. */
function useTableRows(sessionId: string, fileName: string, filter: Filter) {
    const key = JSON.stringify([sessionId, fileName, filter]);
    const [loaded, setLoaded] = useState<Loaded>(EMPTY);
    const pending = useRef(new Set<number>());
    const controller = useRef<AbortController | null>(null);
    const current = useRef(key);

    const fetchBlock = useCallback((block: number) => {
        if (pending.current.has(block)) return;
        pending.current.add(block);
        const signal = controller.current?.signal;
        apiRequest('GET /dbf/session/:id/file/:fileName/rows', {
            params: { id: sessionId, fileName },
            query: { ...filter, offset: block * BLOCK, limit: BLOCK },
            signal,
        })
            .then((result) => {
                if (current.current !== key) return;
                setLoaded((prev) => {
                    const base = prev.key === key ? prev : { ...EMPTY, key };
                    const blocks = new Map(base.blocks);
                    blocks.set(block, result.rows);
                    return { key, blocks, total: result.total, tableTotal: result.tableTotal, letters: result.letters, error: null };
                });
            })
            .catch((error: unknown) => {
                if (signal?.aborted || current.current !== key) return;
                setLoaded((prev) => ({ ...(prev.key === key ? prev : { ...EMPTY, key }), error }));
            })
            .finally(() => {
                if (current.current === key) pending.current.delete(block);
            });
        // key stands for sessionId, fileName and filter.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    useEffect(() => {
        current.current = key;
        pending.current = new Set();
        controller.current?.abort();
        controller.current = new AbortController();
        fetchBlock(0);
        return () => controller.current?.abort();
    }, [key, fetchBlock]);

    const ensure = useCallback((first: number, last: number) => {
        // After a failure, wait for "Try again" instead of asking again on every render.
        if (loaded.key === key && loaded.error !== null) return;
        for (let block = Math.floor(first / BLOCK); block <= Math.floor(Math.max(first, last - 1) / BLOCK); block++)
            if (!(loaded.key === key && loaded.blocks.has(block))) fetchBlock(block);
    }, [fetchBlock, key, loaded]);

    const retry = useCallback(() => {
        pending.current = new Set();
        setLoaded((prev) => ({ ...prev, error: null }));
        fetchBlock(0);
    }, [fetchBlock]);

    return { loaded, fresh: loaded.key === key, ensure, retry };
}

interface TableDataGridProps {
    readonly sessionId: string;
    readonly file: DbfFilePreview;
}

export function TableDataGrid({ sessionId, file }: TableDataGridProps) {
    useLanguage();
    const columns = useMemo(() => file.header.fields.filter((f) => !f.system), [file]);
    const wordColumns = useMemo(() => columns.filter(hasWords), [columns]);
    const widths = useMemo(() => columns.map(columnWidth), [columns]);
    const totalWidth = NUMBER_COLUMN + widths.reduce((sum, w) => sum + w, 0);
    const template = `${NUMBER_COLUMN}px ${widths.map((w) => `${w}px`).join(' ')}`;

    const [searchText, setSearchText] = useState('');
    const search = useDebounced(searchText.trim(), SEARCH_DELAY);
    const [searchColumn, setSearchColumn] = useState('');
    const [sort, setSort] = useState<Sort>(null);
    const [showLetters, setShowLetters] = useState(false);
    const [letterColumn, setLetterColumn] = useState(() => wordColumns[0]?.name ?? '');
    const [letter, setLetter] = useState<string | null>(null);
    const lettersOn = showLetters && letterColumn !== '';

    const filter: Filter = useMemo(() => ({
        search: search || undefined,
        column: searchColumn || undefined,
        sort: sort?.column,
        dir: sort ? (sort.desc ? 'desc' : 'asc') : undefined,
        letterColumn: lettersOn ? letterColumn : undefined,
        letter: lettersOn && letter ? letter : undefined,
        locale: getLanguage(),
    }), [search, searchColumn, sort, lettersOn, letterColumn, letter]);
    const { loaded, fresh, ensure, retry } = useTableRows(sessionId, file.fileName, filter);

    const viewport = useRef<HTMLDivElement>(null);
    const [view, setView] = useState({ top: 0, height: 480 });
    useEffect(() => {
        const element = viewport.current;
        if (!element) return;
        const observer = new ResizeObserver(([entry]) => {
            if (entry) setView((v) => ({ ...v, height: entry.contentRect.height }));
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    // A new filter starts at the top; the scroll event that follows updates the view.
    const filterKey = JSON.stringify(filter);
    useEffect(() => {
        if (viewport.current) viewport.current.scrollTop = 0;
    }, [filterKey]);

    const total = loaded.total ?? 0;
    const bodyHeight = Math.max(0, view.height - HEADER);
    const fullHeight = total * ROW;
    const height = Math.min(fullHeight, MAX_HEIGHT);
    const scale = fullHeight > height && height > bodyHeight ? (fullHeight - bodyHeight) / (height - bodyHeight) : 1;
    const virtualTop = view.top * scale;
    const first = Math.max(0, Math.floor(virtualTop / ROW) - OVERSCAN);
    const last = Math.min(total, Math.ceil((virtualTop + bodyHeight) / ROW) + OVERSCAN);

    // Fetch what came into view once scrolling pauses, not for every block flown past.
    useEffect(() => {
        if (!loaded.total) return;
        const timer = setTimeout(() => ensure(first, last), 60);
        return () => clearTimeout(timer);
    }, [first, last, ensure, loaded.total]);

    const rowAt = (index: number): Row | undefined => loaded.blocks.get(Math.floor(index / BLOCK))?.[index % BLOCK];

    const toggleSort = (name: string) => setSort((s) =>
        s?.column !== name ? { column: name, desc: false } : !s.desc ? { column: name, desc: true } : null);

    const chooseLetter = (next: string | null) => {
        setLetter(next);
        // Browsing by letter means reading in alphabetical order.
        if (next && !sort) setSort({ column: letterColumn, desc: false });
    };

    const busy = !fresh || (loaded.total !== null && last > first && !rowAt(first));
    const count = loaded.total === null
        ? null
        : loaded.total === loaded.tableTotal
            ? `${loaded.total.toLocaleString(getLanguage())} ${plural(loaded.total, translate("record"), translate("records"), translate("records"))}`
            : translate("{0} of {1} {2}", [loaded.total.toLocaleString(getLanguage()), (loaded.tableTotal ?? 0).toLocaleString(getLanguage()), plural(loaded.tableTotal ?? 0, translate("record"), translate("records"), translate("records"))]);

    if (file.totalRecords === 0) {
        return (
            <div className="flex h-32 items-center justify-center border border-dashed text-sm text-muted-foreground">
                {translate("No records to preview — the table is empty or all records are deleted")}
            </div>
        );
    }

    const searchItems = [
        { value: '', label: translate("All fields") },
        ...columns.map((f) => ({ value: f.name, label: f.name })),
    ];
    const letterItems = wordColumns.map((f) => ({ value: f.name, label: f.name }));

    return (
        <div className="flex flex-col gap-2" data-testid="table-data-grid">
            <div className="flex flex-wrap items-center gap-2">
                <label className="relative flex min-w-56 flex-1 items-center">
                    <Search aria-hidden="true" className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" />
                    <Input
                        type="search"
                        value={searchText}
                        onChange={(e) => setSearchText(e.target.value)}
                        placeholder={translate("Search in table")}
                        aria-label={translate("Search in table")}
                        maxLength={200}
                        className="pl-7"
                    />
                </label>
                <Select items={searchItems} value={searchColumn} onValueChange={(v) => setSearchColumn(v ?? '')}>
                    <SelectTrigger size="sm" className="min-w-36" aria-label={translate("Search in field")}>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {searchItems.map((i) => <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>)}
                    </SelectContent>
                </Select>
                {wordColumns.length > 0 && (
                    <Button
                        variant={showLetters ? 'secondary' : 'outline'}
                        size="sm"
                        aria-pressed={showLetters}
                        title={translate("Filter by first letter")}
                        onClick={() => { setShowLetters((v) => !v); setLetter(null); }}
                    >
                        {translate("A–Z")}
                    </Button>
                )}
                <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground tabular-nums" aria-live="polite">
                    {busy && <Loader2 className="size-3.5 animate-spin" aria-label={translate("Loading")} />}
                    {count}
                </span>
            </div>

            {lettersOn && (
                <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label={translate("Filter by first letter")}>
                    <Select items={letterItems} value={letterColumn} onValueChange={(v) => { setLetterColumn(v ?? ''); setLetter(null); }}>
                        <SelectTrigger size="sm" className="mr-1 min-w-32" aria-label={translate("Letter field")}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {letterItems.map((i) => <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <LetterButton active={!letter} onClick={() => chooseLetter(null)} title={translate("All letters")}>{translate("All")}</LetterButton>
                    {(loaded.letters ?? []).map(({ letter: l, count: n }) => (
                        <LetterButton
                            key={l}
                            active={letter === l}
                            onClick={() => chooseLetter(letter === l ? null : l)}
                            title={`${l === '#' ? translate("Other characters") : l}: ${n.toLocaleString(getLanguage())}`}
                        >
                            {l}
                        </LetterButton>
                    ))}
                    {letter && !(loaded.letters ?? []).some((l) => l.letter === letter) && fresh && (
                        <span className="text-xs text-muted-foreground">{translate("Nothing found")}</span>
                    )}
                </div>
            )}

            {loaded.error !== null && fresh ? (
                <div className="flex items-center gap-3 border border-destructive/40 p-3 text-xs text-destructive">
                    <span>{translate("Could not load rows")}: {errorMessage(loaded.error)}</span>
                    <Button size="sm" variant="outline" onClick={retry}>{translate("Try again")}</Button>
                </div>
            ) : null}

            <div
                ref={viewport}
                className="relative h-[60vh] min-h-64 overflow-auto border bg-background text-xs"
                role="grid"
                aria-rowcount={total + 1}
                aria-colcount={columns.length + 1}
                aria-busy={busy}
                onScroll={(e) => {
                    const top = e.currentTarget.scrollTop;
                    setView((v) => (v.top === top ? v : { ...v, top }));
                }}
            >
                <div className="sticky top-0 z-20 grid border-b bg-muted font-medium" role="row" style={{ gridTemplateColumns: template, width: totalWidth, height: HEADER }}>
                    <span role="columnheader" className="sticky left-0 z-10 flex items-center justify-end bg-muted px-2 text-muted-foreground" title={translate("Record number in the file (RECNO)")}>#</span>
                    {columns.map((f) => {
                        const active = sort?.column === f.name;
                        const next = !active ? "Sort A to Z" : !sort.desc ? "Sort Z to A" : "Remove sorting";
                        return (
                            <button
                                key={f.name}
                                type="button"
                                role="columnheader"
                                aria-sort={active ? (sort.desc ? 'descending' : 'ascending') : 'none'}
                                title={`${translate(next)}${f.nullable ? ` · ${translate("May contain NULL")}` : ''}`}
                                className={cn('flex min-w-0 items-center gap-1.5 border-l px-2 text-left hover:bg-primary/5', fieldCategory(f.type) === 'number' && 'justify-end', active && 'text-primary')}
                                onClick={() => toggleSort(f.name)}
                            >
                                <span className="truncate">{f.name}</span>
                                <FieldTypeBadge type={f.type} />
                                {active && (sort.desc ? <ArrowDown className="size-3 shrink-0" /> : <ArrowUp className="size-3 shrink-0" />)}
                            </button>
                        );
                    })}
                </div>
                <div className={cn('relative', !fresh && 'opacity-60 transition-opacity')} style={{ height, width: totalWidth }}>
                    {Array.from({ length: Math.max(0, last - first) }, (_, k) => {
                        const index = first + k;
                        const row = rowAt(index);
                        const style: CSSProperties = { top: index * ROW - virtualTop + view.top, height: ROW, width: totalWidth, gridTemplateColumns: template };
                        return (
                            <div key={index} role="row" aria-rowindex={index + 2} className={cn('absolute left-0 grid border-b border-border/50', index % 2 === 1 && 'bg-muted/30')} style={style}>
                                <span role="rowheader" className="sticky left-0 flex items-center justify-end bg-background px-2 tabular-nums text-muted-foreground">
                                    {row?.recno ?? ''}
                                </span>
                                {row
                                    ? columns.map((f) => {
                                        const value = row.values[f.name];
                                        const cell = cellView(f, value === undefined ? '' : value);
                                        return (
                                            <span
                                                key={f.name}
                                                role="gridcell"
                                                title={cell.title}
                                                className={cn('flex min-w-0 items-center px-2', fieldCategory(f.type) === 'number' && 'justify-end tabular-nums', cell.className)}
                                            >
                                                <span className="truncate">{cell.text}</span>
                                            </span>
                                        );
                                    })
                                    : <span className="col-span-full flex items-center px-2"><span className="h-2 w-40 animate-pulse rounded-sm bg-muted" /></span>}
                            </div>
                        );
                    })}
                </div>
                {fresh && loaded.total === 0 && (
                    <div className="sticky left-0 flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
                        {translate("Nothing found")}
                        {(searchText || letter) && (
                            <Button size="sm" variant="ghost" onClick={() => { setSearchText(''); setLetter(null); }}>
                                <X /> {translate("Reset filters")}
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

function LetterButton({ active, onClick, title, children }: { active: boolean; onClick: () => void; title: string; children: ReactNode }) {
    return (
        <button
            type="button"
            aria-pressed={active}
            title={title}
            onClick={onClick}
            className={cn(
                'h-7 min-w-7 border px-1.5 text-xs font-medium transition-colors hover:bg-primary/10',
                active ? 'border-primary bg-primary text-primary-foreground hover:bg-primary/90' : 'bg-background',
            )}
        >
            {children}
        </button>
    );
}
