import type { QuerySet, SqlDialect } from "@/api/sql-editor.types";
import { quoteIdentifier } from "./sqlEditor";

/** The table a result was read from, when the query is a plain SELECT from one table. */
export interface EditTarget {
  /** Schema (or database) and table name, as the query names them. */
  path: string[];
  /**
   * What the select list makes of the table's columns: `star` when it has * (or t.*), `plain` the
   * result names of plain column references, `computed` the names of expressions and of columns
   * renamed by an alias. Only plain columns may key a row or receive an edit.
   */
  columns: { star: boolean; plain: string[]; computed: string[] };
}
/** Changed values of one result row, by column index; null is SQL NULL. */
export type RowEdits = ReadonlyMap<number, string | null>;
/** Staged changes of a result: result row index → changed cells. */
export type ResultEdits = ReadonlyMap<number, RowEdits>;

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[(?:[^\]]|\]\])+\]|[\p{L}_][\p{L}\p{N}_$#@]*)`;
// Anything that combines rows from more than the one table, or computes new rows.
const NOT_PLAIN = /\b(?:JOIN|UNION|INTERSECT|EXCEPT|GROUP\s+BY|HAVING|DISTINCT|WITH|INTO)\b|\(\s*SELECT\b/i;

function unquote(name: string): string {
  const first = name[0];
  if (first === '"') return name.slice(1, -1).replaceAll('""', '"');
  if (first === "`") return name.slice(1, -1).replaceAll("``", "`");
  if (first === "[") return name.slice(1, -1).replaceAll("]]", "]");
  return name;
}
function splitPath(text: string): string[] {
  const parts = text.match(new RegExp(IDENT, "gu")) ?? [];
  return parts.map(unquote);
}

/** Splits a select list at its top-level commas. */
function selectItems(list: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      items.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(list.slice(start).trim());
  return items;
}

const isQuoted = (name: string) => /^["`[]/.test(name);
const sameIdentifier = (a: string, b: string) =>
  unquote(a) === unquote(b) || (!isQuoted(a) && !isQuoted(b) && a.toLowerCase() === b.toLowerCase());

const COLUMN_ITEM = new RegExp("^(" + IDENT + "(?:\\s*\\.\\s*" + IDENT + "){0,3})(?:\\s+(?:AS\\s+)?(" + IDENT + "))?$", "iu");
const STAR_ITEM = new RegExp("^(?:" + IDENT + "\\s*\\.\\s*){0,3}\\*$", "u");
const ALIAS = new RegExp("\\s(?:AS\\s+)?(" + IDENT + ")$", "iu");

function selectColumns(list: string): EditTarget["columns"] {
  const columns: EditTarget["columns"] = { star: false, plain: [], computed: [] };
  for (const item of selectItems(list)) {
    if (STAR_ITEM.test(item)) {
      columns.star = true;
      continue;
    }
    const column = COLUMN_ITEM.exec(item);
    if (column) {
      const name = splitPath(column[1]).at(-1) ?? "";
      const source = column[1].match(new RegExp(IDENT, "gu"))?.at(-1) ?? name;
      if (!column[2] || sameIdentifier(column[2], source)) columns.plain.push(name);
      else columns.computed.push(unquote(column[2]));
      continue;
    }
    const alias = ALIAS.exec(item);
    columns.computed.push(alias ? unquote(alias[1]) : item);
  }
  return columns;
}

/** Whether a result column is the table column of the same name, read as it is. */
export function isPlainColumn(target: EditTarget | null, name: string): boolean {
  if (!target) return false;
  const same = (other: string) => other.localeCompare(name, undefined, { sensitivity: "accent" }) === 0;
  const { star, plain, computed } = target.columns;
  if (computed.some(same)) return false;
  return plain.some(same) || star;
}

/**
 * The single table a SELECT reads, or null for anything else: joins, unions, grouping,
 * subqueries, CTEs, comments or several statements. Null is the safe answer.
 */
export function editTarget(sql: string): EditTarget | null {
  // Strings may hold anything; take them out before reading the structure.
  const plain = sql.trim().replace(/;\s*$/, "").replace(/'(?:[^']|'')*'/g, "''");
  if (!/^SELECT\b/i.test(plain) || plain.includes(";") || /--|\/\*|#/.test(plain) || NOT_PLAIN.test(plain)) return null;
  const from = /\bFROM\s+([\s\S]+?)(?:\s+(?:WHERE|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR)\b[\s\S]*)?$/i.exec(plain);
  if (!from) return null;
  const clause = new RegExp("^(" + IDENT + "(?:\\s*\\.\\s*" + IDENT + "){0,2})(?:\\s+(?:AS\\s+)?" + IDENT + ")?$", "iu").exec(from[1].trim());
  if (!clause) return null;
  const list = /^SELECT\s+(?:TOP\s*(?:\(\s*\d+\s*\)|\d+)\s+)?([\s\S]+?)\s+FROM\s/i.exec(plain);
  if (!list) return null;
  return { path: splitPath(clause[1]), columns: selectColumns(list[1]) };
}

/** A string literal the engine reads back as exactly this text. */
export function quoteLiteral(value: string | null, engine: SqlDialect): string {
  if (value === null) return "NULL";
  if (engine === "mysql" && value.includes("\\")) {
    // Backslash escapes depend on NO_BACKSLASH_ESCAPES; hex text means the same in both modes.
    const hex = Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, "0")).join("");
    return "_utf8mb4 X'" + hex + "'";
  }
  const quoted = "'" + value.replaceAll("'", "''") + "'";
  return engine === "mssql" ? "N" + quoted : quoted;
}

/** SQL that lists the primary key columns of a table, in key order, as one column of names. */
export function primaryKeySql(engine: SqlDialect, path: readonly string[]): string {
  const table = path.at(-1) ?? "";
  const schema = path.length > 1 ? path.at(-2)! : null;
  const qualified = path.map((p) => quoteIdentifier(p, engine)).join(".");
  switch (engine) {
    case "postgres":
      return (
        "SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) " +
        "WHERE i.indisprimary AND i.indrelid = " + quoteLiteral(qualified, engine) + "::regclass " +
        "ORDER BY array_position(i.indkey, a.attnum);"
      );
    case "mysql":
      return (
        "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE CONSTRAINT_NAME = 'PRIMARY' " +
        "AND TABLE_SCHEMA = " + (schema === null ? "DATABASE()" : quoteLiteral(schema, engine)) +
        " AND TABLE_NAME = " + quoteLiteral(table, engine) + " ORDER BY ORDINAL_POSITION;"
      );
    case "mssql":
      return (
        "SELECT c.name FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id " +
        "JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id " +
        "WHERE i.is_primary_key = 1 AND i.object_id = OBJECT_ID(" + quoteLiteral(qualified, engine) + ") ORDER BY ic.key_ordinal;"
      );
    case "sqlite":
      return (
        "SELECT name FROM " + (schema === null ? "" : quoteIdentifier(schema, engine) + ".") +
        "pragma_table_info(" + quoteLiteral(table, engine) + ") WHERE pk > 0 ORDER BY pk;"
      );
  }
}

/** Statements that write the staged edits, one UPDATE per row, in one transaction. */
export function updateScript(
  engine: SqlDialect,
  path: readonly string[],
  result: QuerySet,
  keys: readonly number[],
  edits: ResultEdits,
): string {
  const table = path.map((p) => quoteIdentifier(p, engine)).join(".");
  const updates: string[] = [];
  for (const [row, cells] of [...edits].sort((a, b) => a[0] - b[0])) {
    if (!cells.size) continue;
    const original = result.rows[row];
    const set = [...cells]
      .sort((a, b) => a[0] - b[0])
      .map(([column, value]) => quoteIdentifier(result.columns[column].name, engine) + " = " + quoteLiteral(value, engine));
    // The row is found by its key as it was read, even when the edit changes the key.
    const where = keys.map((column) => {
      const value = original[column];
      return quoteIdentifier(result.columns[column].name, engine) + (value === null ? " IS NULL" : " = " + quoteLiteral(value, engine));
    });
    updates.push("UPDATE " + table + " SET " + set.join(", ") + " WHERE " + where.join(" AND ") + ";");
  }
  if (!updates.length) return "";
  const [begin, commit] =
    engine === "mssql"
      ? ["SET XACT_ABORT ON;\nBEGIN TRANSACTION;", "COMMIT TRANSACTION;"]
      : engine === "mysql"
        ? ["START TRANSACTION;", "COMMIT;"]
        : ["BEGIN;", "COMMIT;"];
  return [begin, ...updates, commit].join("\n");
}

/** The rows of a result with the staged edits written into them. */
export function applyEdits(result: QuerySet, edits: ResultEdits): QuerySet {
  if (!edits.size) return result;
  return {
    ...result,
    rows: result.rows.map((row, index) => {
      const cells = edits.get(index);
      if (!cells?.size) return row;
      const next = row.slice();
      for (const [column, value] of cells) next[column] = value;
      return next;
    }),
  };
}
