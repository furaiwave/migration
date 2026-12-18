import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { ArrowDown, ArrowUp, Copy, Download, KeyRound, Search, X } from "lucide-react";
import { getLanguage, translate, useLanguage } from "@/i18n";
import type { QuerySet } from "@/api/sql-editor.types";
import { compareValues, downloadText, resultCsv } from "@/lib/sqlEditor";
import { applyEdits, type ResultEdits } from "@/lib/sqlEdits";
import { Button } from "./ui/button";

const ROW = 28;
const HEADER = 32;
const MIN_COLUMN = 64;
const MAX_COLUMN = 480;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** First-letter bucket, as in the table files grid: a letter, "0-9" or "#". */
function letterOf(value: string, locale: string): string {
  const first = LETTER_OR_DIGIT.exec(value)?.[0];
  if (!first) return "#";
  return /\p{N}/u.test(first) ? "0-9" : first.toLocaleUpperCase(locale);
}
const isTextType = (dataType: string | undefined) =>
  !dataType || /char|text|string|clob|name|enum|uuid|json|xml/i.test(dataType);

/** Widths that fit the header and the first rows, in the grid's monospace font. */
function fitWidths(result: QuerySet, sample = 200): number[] {
  return result.columns.map((column, c) => {
    let chars = 0;
    for (let r = 0; r < Math.min(sample, result.rows.length); r++) {
      const value = result.rows[r][c];
      const length = value === null ? 4 : Math.min(80, value.indexOf("\n") >= 0 ? value.indexOf("\n") + 1 : value.length);
      if (length > chars) chars = length;
    }
    const header = column.name.length * 7.4 + Math.min(10, column.dataType?.length ?? 0) * 5.6 + 44;
    return Math.round(Math.min(MAX_COLUMN, Math.max(MIN_COLUMN, chars * 7.4 + 26, Math.min(header, 300))));
  });
}

type Cell = { row: number; column: number };
export interface GridEditing {
  /** Columns that identify a row; shown with a key and edited like the others. */
  keys: readonly number[];
  /** Columns that belong to the table and can be changed. */
  editable: ReadonlySet<number>;
  edits: ResultEdits;
  /** Stages a value for a result row; undefined takes the change back. */
  onEdit(row: number, column: number, value: string | null | undefined): void;
}

export const SqlResultGrid = memo(function SqlResultGrid({
  result,
  editing = null,
  tools,
}: {
  result: QuerySet;
  editing?: GridEditing | null;
  /** Extra controls for the toolbar, such as editing. */
  tools?: ReactNode;
}) {
  const language = useLanguage();
  const viewport = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0, width: 800, height: 360 });
  const [filter, setFilter] = useState("");
  const deferred = useDeferredValue(filter);
  const [sort, setSort] = useState<{ column: number; desc: boolean } | null>(null);
  const [widths, setWidths] = useState(() => fitWidths(result));
  const [selection, setSelection] = useState<{ anchor: Cell; focus: Cell } | null>(null);
  const [inline, setInline] = useState<{ row: number; column: number; value: string } | null>(null);
  const [cell, setCell] = useState<{ row: number; column: number; value: string | null; draft: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [showLetters, setShowLetters] = useState(false);
  const [letterColumn, setLetterColumn] = useState(() =>
    Math.max(0, result.columns.findIndex((c) => isTextType(c.dataType))),
  );
  const [letter, setLetter] = useState<string | null>(null);
  const shown = useMemo(() => (editing ? applyEdits(result, editing.edits) : result), [result, editing]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box) setScroll((value) => ({ ...value, width: box.width, height: box.height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (cell) dialog.current?.showModal();
  }, [cell]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const { rows, letters } = useMemo(() => {
    const query = deferred.toLowerCase().trim();
    let indices = shown.rows.flatMap((row, i) =>
      !query || row.some((value) => value?.toLowerCase().includes(query)) ? [i] : [],
    );
    let letters: { letter: string; count: number }[] | null = null;
    if (showLetters && shown.columns.length > 0) {
      const column = Math.min(letterColumn, shown.columns.length - 1);
      const counts = new Map<string, number>();
      const bucket = new Map<number, string>();
      for (const i of indices) {
        const value = shown.rows[i][column];
        if (!value) continue;
        const l = letterOf(value, language);
        bucket.set(i, l);
        counts.set(l, (counts.get(l) ?? 0) + 1);
      }
      const order = new Intl.Collator(language);
      const weight = (l: string) => (l === "0-9" ? 0 : l === "#" ? 2 : 1);
      letters = [...counts]
        .map(([l, count]) => ({ letter: l, count }))
        .sort((a, b) => weight(a.letter) - weight(b.letter) || order.compare(a.letter, b.letter));
      if (letter) indices = indices.filter((i) => bucket.get(i) === letter);
    }
    if (sort)
      indices.sort(
        (a, b) => compareValues(shown.rows[a][sort.column], shown.rows[b][sort.column]) * (sort.desc ? -1 : 1),
      );
    return { rows: indices, letters };
  }, [shown, deferred, sort, showLetters, letterColumn, letter, language]);

  // Column geometry: the row-number gutter grows with the row count.
  const gutter = Math.max(44, String(shown.rows.length).length * 7 + 22);
  const offsets = useMemo(() => {
    const out = [gutter];
    for (const w of widths) out.push(out[out.length - 1] + w);
    return out;
  }, [widths, gutter]);
  const width = offsets[offsets.length - 1];
  const firstColumn = (x: number) => {
    let lo = 0, hi = widths.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid + 1] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const rowStart = Math.max(0, Math.floor(scroll.top / ROW) - 6);
  const rowEnd = Math.min(rows.length, rowStart + Math.ceil(scroll.height / ROW) + 14);
  const colStart = Math.max(0, firstColumn(scroll.left + gutter) - 2);
  const colEnd = Math.min(shown.columns.length, firstColumn(scroll.left + scroll.width) + 3);
  const visibleColumns = Array.from({ length: Math.max(0, colEnd - colStart) }, (_, i) => colStart + i);

  const range = selection && {
    top: Math.min(selection.anchor.row, selection.focus.row),
    bottom: Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.column, selection.focus.column),
    right: Math.max(selection.anchor.column, selection.focus.column),
  };
  const selected = (row: number, column: number) =>
    !!range && row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;
  const canEdit = (column: number) => !!editing?.editable.has(column);

  // Keeps the focused cell visible and focused after keyboard moves.
  const pendingFocus = useRef<Cell | null>(null);
  const reveal = useCallback(
    (target: Cell) => {
      const element = viewport.current;
      if (!element) return;
      const top = target.row * ROW, left = offsets[target.column], right = offsets[target.column + 1];
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + ROW > element.scrollTop + element.clientHeight - HEADER) element.scrollTop = top + ROW - element.clientHeight + HEADER;
      if (left - gutter < element.scrollLeft) element.scrollLeft = left - gutter;
      else if (right > element.scrollLeft + element.clientWidth) element.scrollLeft = right - element.clientWidth;
      pendingFocus.current = target;
      setScroll((value) => ({ ...value, top: element.scrollTop, left: element.scrollLeft }));
    },
    [offsets, gutter],
  );
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target || inline) return;
    const element = viewport.current?.querySelector<HTMLElement>(`[data-cell="${target.row}:${target.column}"]`);
    if (element) {
      pendingFocus.current = null;
      element.focus({ preventScroll: true });
    }
  });

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
    } catch {
      setCopied(null);
    }
  };
  const copySelection = () => {
    if (!range) return;
    const lines: string[] = [];
    for (let r = range.top; r <= range.bottom; r++) {
      const row = shown.rows[rows[r]];
      const values: string[] = [];
      for (let c = range.left; c <= range.right; c++) values.push(row[c] ?? "");
      lines.push(values.join("\t"));
    }
    void copy(lines.join("\n"), "selection");
  };
  const open = (target: Cell) => {
    const source = rows[target.row];
    const value = shown.rows[source][target.column];
    setCell({ row: source, column: target.column, value, draft: value ?? "" });
  };
  const startEdit = (target: Cell, initial?: string) => {
    const source = rows[target.row];
    const value = shown.rows[source][target.column];
    // Multi-line values need the larger editor.
    if (initial === undefined && value?.includes("\n")) return open(target);
    setInline({ row: target.row, column: target.column, value: initial ?? value ?? "" });
  };
  const commitInline = (move?: Cell) => {
    if (!inline || !editing) return;
    const source = rows[inline.row];
    const before = result.rows[source][inline.column];
    // Typing the original value back takes the change back.
    editing.onEdit(source, inline.column, inline.value === before ? undefined : inline.value);
    setInline(null);
    const next = move ?? { row: inline.row, column: inline.column };
    setSelection({ anchor: next, focus: next });
    reveal(next);
  };
  const onGridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (inline || !selection || !rows.length) return;
    const { focus } = selection;
    const mod = event.ctrlKey || event.metaKey;
    const move = (row: number, column: number) => {
      const next = {
        row: Math.max(0, Math.min(rows.length - 1, row)),
        column: Math.max(0, Math.min(shown.columns.length - 1, column)),
      };
      setSelection(event.shiftKey ? { anchor: selection.anchor, focus: next } : { anchor: next, focus: next });
      reveal(next);
    };
    const page = Math.max(1, Math.floor((scroll.height - HEADER) / ROW) - 1);
    switch (event.key) {
      case "ArrowDown": move(focus.row + 1, focus.column); break;
      case "ArrowUp": move(focus.row - 1, focus.column); break;
      case "ArrowRight": move(focus.row, focus.column + 1); break;
      case "ArrowLeft": move(focus.row, focus.column - 1); break;
      case "PageDown": move(focus.row + page, focus.column); break;
      case "PageUp": move(focus.row - page, focus.column); break;
      case "Home": move(mod ? 0 : focus.row, 0); break;
      case "End": move(mod ? rows.length - 1 : focus.row, shown.columns.length - 1); break;
      case "Tab": move(focus.row, focus.column + (event.shiftKey ? -1 : 1)); break;
      case "Enter":
        if (canEdit(focus.column) && !event.shiftKey) startEdit(focus);
        else open(focus);
        break;
      case "F2":
        if (canEdit(focus.column)) startEdit(focus);
        break;
      case "a":
      case "A":
        if (!mod) return;
        setSelection({ anchor: { row: 0, column: 0 }, focus: { row: rows.length - 1, column: shown.columns.length - 1 } });
        break;
      case "c":
      case "C":
        if (!mod) return;
        copySelection();
        break;
      case "Delete":
        if (!editing || !range) return;
        for (let r = range.top; r <= range.bottom; r++)
          for (let c = range.left; c <= range.right; c++) if (canEdit(c)) editing.onEdit(rows[r], c, null);
        break;
      default:
        // Typing on a cell starts editing it with that character.
        if (editing && canEdit(focus.column) && event.key.length === 1 && !mod && !event.altKey) {
          startEdit(focus, event.key);
          break;
        }
        return;
    }
    event.preventDefault();
  };

  const resize = useRef<{ column: number; start: number; width: number } | null>(null);
  const resizeHandlers = (column: number) => ({
    onPointerDown: (event: PointerEvent<HTMLSpanElement>) => {
      event.stopPropagation();
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      resize.current = { column, start: event.clientX, width: widths[column] };
    },
    onPointerMove: (event: PointerEvent<HTMLSpanElement>) => {
      const from = resize.current;
      if (!from) return;
      const next = Math.max(MIN_COLUMN, Math.min(1200, from.width + event.clientX - from.start));
      setWidths((value) => value.map((w, i) => (i === from.column ? next : w)));
    },
    onPointerUp: () => (resize.current = null),
    onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
    onDoubleClick: (event: { stopPropagation(): void }) => {
      event.stopPropagation();
      // Fit this column to the rows the filter and sort show.
      const fitted = fitWidths({ ...shown, rows: rows.slice(0, 500).map((i) => shown.rows[i]) }, 500)[column];
      setWidths((value) => value.map((w, i) => (i === column ? fitted : w)));
    },
  });

  const closeDialog = () => {
    dialog.current?.close();
    setCell(null);
  };
  const saveDialog = (value: string | null) => {
    if (!cell || !editing) return;
    const before = result.rows[cell.row][cell.column];
    editing.onEdit(cell.row, cell.column, value === before ? undefined : value);
    closeDialog();
  };
  const keyColumns = new Set(editing?.keys ?? []);
  const exportName = "query-result";
  return (
    <div className="sql-results">
      <div className="sql-result-tools">
        <label className="sql-result-filter">
          <Search aria-hidden="true" />
          <span className="sr-only">{translate("Filter results")}</span>
          <input
            type="search"
            placeholder={translate("Filter results")}
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setSelection(null);
              if (viewport.current) viewport.current.scrollTop = 0;
              setScroll((v) => ({ ...v, top: 0 }));
            }}
          />
        </label>
        {shown.columns.length > 0 && (
          <Button
            size="sm"
            variant={showLetters ? "secondary" : "outline"}
            aria-pressed={showLetters}
            title={translate("Filter by first letter")}
            onClick={() => {
              setShowLetters((v) => !v);
              setLetter(null);
              setSelection(null);
            }}
          >
            {translate("A–Z")}
          </Button>
        )}
        <span>
          {rows.length.toLocaleString(getLanguage())} / {shown.rows.length.toLocaleString(getLanguage())} {translate("Rows")}
        </span>
        {tools}
        {shown.columns.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!range}
            title={translate("Copy selected cells (Ctrl+C)")}
            onClick={copySelection}
          >
            <Copy /> {translate(copied === "selection" ? "Copied" : "Copy")}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          onClick={() => downloadText(exportName + ".csv", resultCsv(shown), "text/csv;charset=utf-8")}
        >
          <Download /> CSV
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            downloadText(
              exportName + ".json",
              JSON.stringify({ columns: shown.columns, rows: shown.rows }, null, 2),
              "application/json",
            )
          }
        >
          <Download /> JSON
        </Button>
      </div>
      {letters && (
        <div className="sql-result-letters" role="toolbar" aria-label={translate("Filter by first letter")}>
          <select
            aria-label={translate("Letter field")}
            value={letterColumn}
            onChange={(e) => {
              setLetterColumn(Number(e.target.value));
              setLetter(null);
            }}
          >
            {shown.columns.map((c, i) => (
              <option key={i} value={i}>
                {c.name}
              </option>
            ))}
          </select>
          <button type="button" aria-pressed={!letter} title={translate("All letters")} onClick={() => setLetter(null)}>
            {translate("All")}
          </button>
          {letters.map(({ letter: l, count }) => (
            <button
              key={l}
              type="button"
              aria-pressed={letter === l}
              title={(l === "#" ? translate("Other characters") : l) + ": " + count.toLocaleString(getLanguage())}
              onClick={() => {
                setLetter(letter === l ? null : l);
                setSelection(null);
                if (letter !== l && !sort) setSort({ column: letterColumn, desc: false });
              }}
            >
              {l}
            </button>
          ))}
        </div>
      )}
      {(result.truncated || result.clipped) && (
        <p className="sql-notice">
          {translate(
            result.clipped
              ? "Some values or columns were shortened."
              : "The result limit was reached. Add a WHERE clause or increase the row limit.",
          )}
        </p>
      )}
      {!shown.columns.length ? (
        <div className="sql-empty-result">
          {translate("Query completed")}
          {result.affectedRows !== null && (
            <>
              {" "}
              · {translate("Affected rows")}: {result.affectedRows}
            </>
          )}
        </div>
      ) : (
        <div
          ref={viewport}
          className="sql-grid-viewport"
          role="grid"
          aria-label={translate("Query results")}
          aria-rowcount={rows.length + 1}
          aria-colcount={shown.columns.length + 1}
          aria-multiselectable="true"
          data-editing={editing ? "true" : undefined}
          onKeyDown={onGridKey}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop, left = e.currentTarget.scrollLeft;
            setScroll((value) => ({ ...value, top, left }));
          }}
        >
          <div className="sql-grid-header" role="row" style={{ width }}>
            <span className="sql-grid-number" role="columnheader" style={{ width: gutter }}>
              #
            </span>
            {visibleColumns.map((index) => {
              const column = shown.columns[index];
              return (
                <div
                  key={index}
                  role="columnheader"
                  tabIndex={-1}
                  aria-colindex={index + 2}
                  aria-sort={sort?.column === index ? (sort.desc ? "descending" : "ascending") : "none"}
                  className={keyColumns.has(index) ? "is-key" : canEdit(index) ? "is-editable" : undefined}
                  style={{ left: offsets[index], width: widths[index] }}
                  title={column.name + (column.dataType ? " · " + column.dataType : "")}
                  onClick={() => {
                    setSelection(null);
                    setSort((value) => ({ column: index, desc: value?.column === index ? !value.desc : false }));
                  }}
                >
                  {keyColumns.has(index) && <KeyRound size={11} aria-label={translate("Primary key")} />}
                  <span>{column.name}</span>
                  {sort?.column === index && (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
                  {column.dataType && <small>{column.dataType}</small>}
                  <span
                    className="sql-grid-resize"
                    aria-hidden="true"
                    title={translate("Drag to resize, double-click to fit")}
                    {...resizeHandlers(index)}
                  />
                </div>
              );
            })}
          </div>
          <div style={{ height: rows.length * ROW, width, position: "relative" }}>
            {rows.slice(rowStart, rowEnd).map((source, i) => {
              const index = rowStart + i, row = shown.rows[source];
              const changed = editing?.edits.get(source);
              return (
                <div
                  role="row"
                  aria-rowindex={index + 2}
                  className={"sql-grid-row" + (index % 2 ? " is-odd" : "") + (changed?.size ? " is-changed" : "")}
                  key={source}
                  style={{ top: index * ROW, width, height: ROW }}
                >
                  <span
                    className="sql-grid-number"
                    role="rowheader"
                    style={{ width: gutter }}
                    onClick={() =>
                      setSelection({ anchor: { row: index, column: 0 }, focus: { row: index, column: shown.columns.length - 1 } })
                    }
                  >
                    {source + 1}
                  </span>
                  {visibleColumns.map((c) => {
                    const value = row[c];
                    const position = { row: index, column: c };
                    if (inline && inline.row === index && inline.column === c)
                      return (
                        <input
                          key={c}
                          autoFocus
                          className="sql-grid-input"
                          aria-label={translate("Edit {0}", [shown.columns[c].name])}
                          style={{ left: offsets[c], width: widths[c] }}
                          value={inline.value}
                          onChange={(e) => setInline({ ...inline, value: e.target.value })}
                          onBlur={() => commitInline()}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitInline({ row: Math.min(rows.length - 1, index + 1), column: c });
                            } else if (e.key === "Tab") {
                              e.preventDefault();
                              commitInline({ row: index, column: Math.max(0, Math.min(shown.columns.length - 1, c + (e.shiftKey ? -1 : 1))) });
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setInline(null);
                              reveal(position);
                            }
                          }}
                        />
                      );
                    const isSelected = selected(index, c);
                    return (
                      <button
                        key={c}
                        type="button"
                        role="gridcell"
                        aria-colindex={c + 2}
                        aria-selected={isSelected}
                        data-cell={index + ":" + c}
                        tabIndex={selection?.focus.row === index && selection.focus.column === c ? 0 : -1}
                        className={
                          (value === null ? "is-null" : "") +
                          (changed?.has(c) ? " is-edited" : "") +
                          (isSelected ? " is-selected" : "") +
                          (selection?.focus.row === index && selection.focus.column === c ? " is-focus" : "")
                        }
                        style={{ left: offsets[c], width: widths[c] }}
                        title={value === null ? "NULL" : value.slice(0, 256)}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          setSelection((current) =>
                            e.shiftKey && current ? { anchor: current.anchor, focus: position } : { anchor: position, focus: position },
                          );
                        }}
                        onDoubleClick={() => (canEdit(c) ? startEdit(position) : open(position))}
                      >
                        {value === null ? (
                          <em>NULL</em>
                        ) : value === "" ? (
                          <span className="sql-empty-string">""</span>
                        ) : (
                          value
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {!rows.length && <p className="sql-empty-result">{translate("No rows returned")}</p>}
        </div>
      )}
      <dialog ref={dialog} className="sql-value-dialog" onCancel={() => setCell(null)} onClose={() => setCell(null)}>
        <div>
          <strong>{cell ? shown.columns[cell.column]?.name : ""}</strong>
          <Button variant="ghost" size="icon-sm" aria-label={translate("Close")} onClick={closeDialog}>
            <X />
          </Button>
        </div>
        <textarea
          aria-label={translate("Cell value")}
          readOnly={!cell || !canEdit(cell.column)}
          value={cell ? (canEdit(cell.column) ? cell.draft : (cell.value ?? "NULL")) : ""}
          onChange={(e) => cell && setCell({ ...cell, draft: e.target.value })}
          spellCheck={false}
        />
        <div className="sql-value-actions">
          <Button variant="outline" size="sm" onClick={() => void copy(cell?.value ?? "NULL", "value")}>
            <Copy />
            {translate(copied === "value" ? "Copied" : "Copy")}
          </Button>
          {cell && canEdit(cell.column) && (
            <>
              <span className="sql-toolbar-spacer" />
              <Button variant="ghost" size="sm" onClick={() => saveDialog(null)}>
                {translate("Set NULL")}
              </Button>
              <Button size="sm" onClick={() => saveDialog(cell.draft)}>
                {translate("Apply to cell")}
              </Button>
            </>
          )}
        </div>
      </dialog>
    </div>
  );
});
