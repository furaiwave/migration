import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { translate } from '@/i18n';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { FieldTypeBadge } from "./FieldTypeBadge";
import { cn } from "@/lib/utils";
import { fieldCategory, type DbfFieldDescriptor } from "@/api/api.types";

interface RecordPreviewTableProps {
    readonly fields: readonly DbfFieldDescriptor[]
    /** Values as text; null where Visual FoxPro stored NULL. */
    readonly rows: ReadonlyArray<Readonly<Record<string, string | null>>>
}

// Line breaks would otherwise collapse into spaces; show them, keep the row one line high.
const oneLine = (value: string): string => value.replace(/\r?\n/g, ' ↵ ')

const isDbfDate = (value: string): boolean => /^\d{8}$/.test(value)

// DBF stores dates as YYYYMMDD; show them the way MySQL will.
const formatDate = (value: string): string => `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`

/** How one cell is shown: the text, its colour, and a tooltip where the text alone is not enough. */
function cellView(field: DbfFieldDescriptor, value: string | null): { text: string; className?: string; title?: string } {
    if (value === null) return { text: 'NULL', className: 'text-xs font-medium tracking-wide text-sky-700 dark:text-sky-300', get title() { return translate("NULL in Visual FoxPro — also NULL in MySQL") } }
    if (value === '') return { text: '∅', className: 'text-muted-foreground/50', get title() { return translate("Empty") } }
    if (value.startsWith('(memo:')) return { text: value, className: 'italic text-rose-700 dark:text-rose-300' }
    if (field.type === 'L') {
        return value === 'true'
            ? { get text() { return translate("✓ yes") }, className: 'text-emerald-700 dark:text-emerald-300' }
            : { get text() { return translate("✗ no") }, className: 'text-muted-foreground' }
    }
    if (field.type === 'D') {
        return isDbfDate(value)
            ? { text: formatDate(value) }
            : { text: value, className: 'text-amber-700 dark:text-amber-300', get title() { return translate("Invalid date — becomes NULL in MySQL") } }
    }
    if (field.type === 'Q') return { text: value, className: 'font-mono text-xs' }
    const long = value.length > 40 || /\n/.test(value)
    return { text: oneLine(value), title: long ? value : undefined }
}

export function RecordPreviewTable({ fields, rows }: RecordPreviewTableProps){
    // _NullFlags is FoxPro's bookkeeping; its meaning is already in the NULL cells.
    const columns = fields.filter((f) => !f.system)
    const [sort, setSort] = useState<{ column: string; desc: boolean } | null>(null)
    const sortedRows = useMemo(() => {
        const indexed = rows.map((row, index) => ({ row, index }))
        if (!sort) return indexed

        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
        indexed.sort((a, b) => {
            const left = a.row[sort.column] ?? ''
            const right = b.row[sort.column] ?? ''
            // Keep NULL and empty values at the bottom in either direction.
            if (!left && right) return 1
            if (left && !right) return -1
            const compared = collator.compare(left, right) * (sort.desc ? -1 : 1)
            return compared || a.index - b.index
        })
        return indexed
    }, [rows, sort])

    if(rows.length === 0) {
        return(
            <div className="flex h-32 items-center justify-center border border-dashed text-sm text-muted-foreground">
                {translate("No records to preview — the table is empty or all records are deleted")}
            </div>
        )
    }

    return(
        <Table containerClassName="max-h-[60vh]">
            <TableHeader>
                <TableRow>
                    <TableHead className="w-12 text-right text-muted-foreground">#</TableHead>
                    {columns.map((f) => (
                        <TableHead key={f.name} className={cn(fieldCategory(f.type) === 'number' && 'text-right')}>
                            <button
                                type="button"
                                className="inline-flex items-center gap-2"
                                title={translate(sort?.column === f.name && !sort.desc ? "Sort Z to A" : "Sort A to Z")}
                                aria-label={`${f.name}: ${translate(sort?.column === f.name && !sort.desc ? "Sort Z to A" : "Sort A to Z")}`}
                                aria-sort={sort?.column === f.name ? (sort.desc ? 'descending' : 'ascending') : 'none'}
                                onClick={() => setSort((current) => ({
                                    column: f.name,
                                    desc: current?.column === f.name ? !current.desc : false,
                                }))}
                            >
                                <span title={f.nullable ? translate("May contain NULL") : undefined}>{f.name}</span>
                                <FieldTypeBadge type={f.type} />
                                {sort?.column === f.name && (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
                            </button>
                        </TableHead>
                    ))}
                </TableRow>
            </TableHeader>
            <TableBody>
                {sortedRows.map(({ row, index }) => (
                    <TableRow key={index}>
                        <TableCell className="text-right tabular-nums text-muted-foreground">{index + 1}</TableCell>
                        {columns.map((f) => {
                            // Only a missing key is empty; null is NULL and must stay distinguishable.
                            const value = row[f.name]
                            const view = cellView(f, value === undefined ? '' : value)
                            return (
                                <TableCell
                                    key={f.name}
                                    title={view.title}
                                    className={cn(fieldCategory(f.type) === 'number' && 'text-right tabular-nums', view.className)}
                                >
                                    {/* max-width is ignored on <td> itself, so the limit sits on an inner block. */}
                                    <span className="block max-w-[28rem] truncate">{view.text}</span>
                                </TableCell>
                            )
                        })}
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    )
}
