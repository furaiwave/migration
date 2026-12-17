import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ArrowDown, ArrowUp, Copy, Download, X } from "lucide-react";
import { getLanguage, translate, useLanguage } from "@/i18n";
import type { QuerySet } from "@/api/sql-editor.types";
import { compareValues, downloadText, resultCsv } from "@/lib/sqlEditor";
import { Button } from "./ui/button";
const ROW = 30,
  COLUMN = 180,
  GUTTER = 48;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** First-letter bucket, as in the table files grid: a letter, "0-9" or "#". */
function letterOf(value: string, locale: string): string {
  const first = LETTER_OR_DIGIT.exec(value)?.[0];
  if (!first) return "#";
  return /\p{N}/u.test(first) ? "0-9" : first.toLocaleUpperCase(locale);
}
const isTextType = (dataType: string | undefined) =>
  !dataType || /char|text|string|clob|name|enum|uuid|json|xml/i.test(dataType);
export const SqlResultGrid = memo(function SqlResultGrid({
  result,
}: {
  result: QuerySet;
}) {
  useLanguage();
  const viewport = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [scroll, setScroll] = useState({
    top: 0,
    left: 0,
    width: 800,
    height: 360,
  });
  const [filter, setFilter] = useState("");
  const deferred = useDeferredValue(filter);
  const [sort, setSort] = useState<{ column: number; desc: boolean } | null>(
    null,
  );
  const [cell, setCell] = useState<{
    column: string;
    value: string | null;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const [showLetters, setShowLetters] = useState(false);
  const [letterColumn, setLetterColumn] = useState(() =>
    Math.max(
      0,
      result.columns.findIndex((c) => isTextType(c.dataType)),
    ),
  );
  const [letter, setLetter] = useState<string | null>(null);
  const language = useLanguage();
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box)
        setScroll((value) => ({
          ...value,
          width: box.width,
          height: box.height,
        }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (cell) dialog.current?.showModal();
  }, [cell]);
  const { rows, letters } = useMemo(() => {
    const query = deferred.toLowerCase().trim();
    let indices = result.rows.flatMap((row, i) =>
      !query || row.some((value) => value?.toLowerCase().includes(query))
        ? [i]
        : [],
    );
    let letters: { letter: string; count: number }[] | null = null;
    if (showLetters && result.columns.length > 0) {
      const column = Math.min(letterColumn, result.columns.length - 1);
      const counts = new Map<string, number>();
      const bucket = new Map<number, string>();
      for (const i of indices) {
        const value = result.rows[i][column];
        if (!value) continue;
        const l = letterOf(value, language);
        bucket.set(i, l);
        counts.set(l, (counts.get(l) ?? 0) + 1);
      }
      const order = new Intl.Collator(language);
      const weight = (l: string) => (l === "0-9" ? 0 : l === "#" ? 2 : 1);
      letters = [...counts]
        .map(([l, count]) => ({ letter: l, count }))
        .sort(
          (a, b) =>
            weight(a.letter) - weight(b.letter) ||
            order.compare(a.letter, b.letter),
        );
      if (letter) indices = indices.filter((i) => bucket.get(i) === letter);
    }
    if (sort)
      indices.sort(
        (a, b) =>
          compareValues(
            result.rows[a][sort.column],
            result.rows[b][sort.column],
          ) * (sort.desc ? -1 : 1),
      );
    return { rows: indices, letters };
  }, [result, deferred, sort, showLetters, letterColumn, letter, language]);
  const rowStart = Math.max(0, Math.floor((scroll.top - ROW) / ROW) - 6);
  const rowEnd = Math.min(
    rows.length,
    rowStart + Math.ceil(scroll.height / ROW) + 14,
  );
  const colStart = Math.max(0, Math.floor((scroll.left - GUTTER) / COLUMN) - 2);
  const colEnd = Math.min(
    result.columns.length,
    colStart + Math.ceil(scroll.width / COLUMN) + 5,
  );
  const width = GUTTER + result.columns.length * COLUMN;
  const columns = result.columns.slice(colStart, colEnd);
  const close = () => {
    dialog.current?.close();
    setCell(null);
    setCopied(false);
  };
  return (
    <div className="sql-results">
      <div className="sql-result-tools">
        <label>
          {translate("Filter results")}
          <input
            type="search"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              if (viewport.current) viewport.current.scrollTop = 0;
              setScroll((v) => ({ ...v, top: 0 }));
            }}
          />
        </label>
        {result.columns.length > 0 && (
          <Button
            size="sm"
            variant={showLetters ? "secondary" : "outline"}
            aria-pressed={showLetters}
            title={translate("Filter by first letter")}
            onClick={() => {
              setShowLetters((v) => !v);
              setLetter(null);
            }}
          >
            {translate("A–Z")}
          </Button>
        )}
        <span>
          {rows.length} / {result.rows.length} {translate("Rows")}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            downloadText(
              "query-result.csv",
              resultCsv(result),
              "text/csv;charset=utf-8",
            )
          }
        >
          <Download /> CSV
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            downloadText(
              "query-result.json",
              JSON.stringify(
                { columns: result.columns, rows: result.rows },
                null,
                2,
              ),
              "application/json",
            )
          }
        >
          <Download /> JSON
        </Button>
      </div>
      {letters && (
        <div
          className="sql-result-letters"
          role="toolbar"
          aria-label={translate("Filter by first letter")}
        >
          <select
            aria-label={translate("Letter field")}
            value={letterColumn}
            onChange={(e) => {
              setLetterColumn(Number(e.target.value));
              setLetter(null);
            }}
          >
            {result.columns.map((c, i) => (
              <option key={i} value={i}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-pressed={!letter}
            title={translate("All letters")}
            onClick={() => setLetter(null)}
          >
            {translate("All")}
          </button>
          {letters.map(({ letter: l, count }) => (
            <button
              key={l}
              type="button"
              aria-pressed={letter === l}
              title={
                (l === "#" ? translate("Other characters") : l) +
                ": " +
                count.toLocaleString(getLanguage())
              }
              onClick={() => {
                setLetter(letter === l ? null : l);
                if (letter !== l && !sort)
                  setSort({ column: letterColumn, desc: false });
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
      {!result.columns.length ? (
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
          aria-colcount={result.columns.length + 1}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop,
              left = e.currentTarget.scrollLeft;
            setScroll((value) => ({ ...value, top, left }));
          }}
        >
          <div className="sql-grid-header" role="row" style={{ width }}>
            <span className="sql-grid-number" role="columnheader">
              #
            </span>
            {columns.map((column, i) => {
              const index = colStart + i;
              return (
                <button
                  key={index}
                  role="columnheader"
                  aria-colindex={index + 2}
                  aria-sort={
                    sort?.column === index
                      ? sort.desc
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                  style={{ left: GUTTER + index * COLUMN, width: COLUMN }}
                  title={column.dataType}
                  onClick={() =>
                    setSort((value) => ({
                      column: index,
                      desc: value?.column === index ? !value.desc : false,
                    }))
                  }
                >
                  <span>{column.name}</span>
                  {sort?.column === index &&
                    (sort.desc ? (
                      <ArrowDown size={12} />
                    ) : (
                      <ArrowUp size={12} />
                    ))}
                  {column.dataType && <small>{column.dataType}</small>}
                </button>
              );
            })}
          </div>
          <div
            style={{ height: rows.length * ROW, width, position: "relative" }}
          >
            {rows.slice(rowStart, rowEnd).map((source, i) => {
              const index = rowStart + i,
                row = result.rows[source];
              return (
                <div
                  role="row"
                  aria-rowindex={index + 2}
                  className="sql-grid-row"
                  key={source}
                  style={{ top: index * ROW, width, height: ROW }}
                >
                  <span className="sql-grid-number" role="rowheader">
                    {source + 1}
                  </span>
                  {columns.map((column, j) => {
                    const c = colStart + j,
                      value = row[c];
                    return (
                      <button
                        key={c}
                        role="gridcell"
                        aria-colindex={c + 2}
                        className={value === null ? "is-null" : ""}
                        style={{ left: GUTTER + c * COLUMN, width: COLUMN }}
                        title={value === null ? "NULL" : value.slice(0, 256)}
                        onDoubleClick={() =>
                          setCell({ column: column.name, value })
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            setCell({ column: column.name, value });
                          }
                        }}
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
          {!rows.length && (
            <p className="sql-empty-result">{translate("No rows returned")}</p>
          )}
        </div>
      )}
      <dialog
        ref={dialog}
        className="sql-value-dialog"
        onCancel={() => {
          setCell(null);
          setCopied(false);
        }}
      >
        <div>
          <strong>{cell?.column}</strong>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={translate("Close")}
            onClick={close}
          >
            <X />
          </Button>
        </div>
        <textarea
          aria-label={translate("Cell value")}
          readOnly
          value={cell?.value ?? "NULL"}
          spellCheck={false}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void navigator.clipboard
              .writeText(cell?.value ?? "NULL")
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }}
        >
          <Copy />
          {translate(copied ? "Copied" : "Copy")}
        </Button>
      </dialog>
    </div>
  );
});
