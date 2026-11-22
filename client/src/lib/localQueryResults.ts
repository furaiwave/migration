import type { QueryColumn, QueryReport, QuerySet } from "../api/sql-editor.types";

const MAX_BYTES = 2_000_000;
const MAX_COLUMNS = 512;
const MAX_CELL = 16_384;
const MAX_SETS = 16;
const encoder = new TextEncoder();
type Value = string | number | bigint | Uint8Array | null;

function clip(value: string, bytes: number): string {
  if (value.length <= Math.floor(bytes / 3)) return value;
  const { read } = encoder.encodeInto(value, new Uint8Array(bytes));
  return value.slice(0, read);
}

export class LocalQueryResults {
  readonly report: QueryReport = { connector: "wasm", elapsedMs: 0, sets: [], truncated: false, error: null };
  private current: QuerySet | undefined;
  private bytes = 0;

  constructor(private readonly limit: number) {}

  begin(columns: QueryColumn[]) {
    this.current = undefined;
    const names = columns.slice(0, MAX_COLUMNS).map(({ name, dataType }) => ({ name: clip(name, 256), dataType }));
    const size = encoder.encode(JSON.stringify(names)).byteLength;
    if (this.report.sets.length >= MAX_SETS || this.bytes + size >= MAX_BYTES) {
      this.report.truncated = true;
      return;
    }
    this.bytes += size;
    this.current = {
      columns: names, rows: [], affectedRows: null, rowCount: 0, truncated: false,
      clipped: columns.length > MAX_COLUMNS || names.some((column, index) => column.name !== columns[index].name),
    };
    this.report.sets.push(this.current);
  }

  wantsRow() {
    const set = this.current;
    if (!set) return false;
    set.rowCount++;
    if (set.rows.length < this.limit && !set.truncated) return true;
    set.truncated = this.report.truncated = true;
    return false;
  }

  row(values: Value[]) {
    const set = this.current;
    if (!set) return;
    const row = values.slice(0, set.columns.length).map(value => {
      if (value === null) return null;
      if (value instanceof Uint8Array) {
        const length = (MAX_CELL - 2) / 2;
        if (value.length > length) set.clipped = true;
        return "\\x" + Array.from(value.subarray(0, length), byte => byte.toString(16).padStart(2, "0")).join("");
      }
      const text = String(value);
      const retained = clip(text, MAX_CELL);
      if (retained.length < text.length) set.clipped = true;
      return retained;
    });
    const size = encoder.encode(JSON.stringify(row)).byteLength + 1;
    if (this.bytes + size > MAX_BYTES) {
      set.truncated = this.report.truncated = true;
      return;
    }
    this.bytes += size;
    set.rows.push(row);
  }

  finish(affectedRows: string | null, hasColumns: boolean) {
    if (!hasColumns) this.begin([]);
    if (this.current && !hasColumns) this.current.affectedRows = affectedRows;
    this.current = undefined;
  }
}
