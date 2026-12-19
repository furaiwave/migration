// SQL the schema tree's context menu writes for a table, a view or a column.
import { quoteIdentifier } from "./sqlEditor";

type Dialect = "postgres" | "mysql" | "mssql" | "sqlite";
export interface TemplateColumn {
  name: string;
  dataType: string;
  nullable?: boolean;
  primary?: boolean;
}
export interface TemplateObject {
  kind: string;
  path: readonly string[];
  columns: readonly TemplateColumn[];
}
/** A query that returns an object's definition, and how to read it from the result. */
export interface DefinitionQuery {
  sql: string;
  /** The result cell that holds the text: [row, column]. */
  cell: [number, number];
  /** Text that goes before the returned definition, such as "CREATE VIEW … AS". */
  prefix?: string;
}

const name = (path: readonly string[], dialect: Dialect) => path.map((part) => quoteIdentifier(part, dialect)).join(".");
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const typed = (column: TemplateColumn) =>
  column.name + " " + column.dataType + (column.primary ? " PK" : "") + (column.nullable === false ? " NOT NULL" : "");

export function countSql(dialect: Dialect, path: readonly string[]): string {
  return "SELECT count(*) AS total\nFROM " + name(path, dialect) + ";";
}

/** A SELECT that lists every column, which is easier to trim than "*". */
export function selectColumnsSql(dialect: Dialect, object: TemplateObject, limit: number): string {
  const count = Math.max(1, Math.min(5000, Math.floor(limit)));
  const columns = object.columns.length
    ? object.columns.map((column) => "  " + quoteIdentifier(column.name, dialect)).join(",\n")
    : "  *";
  const head = dialect === "mssql" ? "SELECT TOP (" + count + ")\n" : "SELECT\n";
  return head + columns + "\nFROM " + name(object.path, dialect) + (dialect === "mssql" ? ";" : "\nLIMIT " + count + ";");
}

/** An INSERT with one NULL per column and the column's type alongside, to fill in before running. */
export function insertSql(dialect: Dialect, object: TemplateObject): string {
  const columns = object.columns;
  const values = columns.map((column, index) => "  NULL" + (index < columns.length - 1 ? "," : "") + " -- " + typed(column));
  return (
    "INSERT INTO " + name(object.path, dialect) + " (" +
    columns.map((column) => quoteIdentifier(column.name, dialect)).join(", ") +
    ")\nVALUES (\n" + values.join("\n") + "\n);"
  );
}

/**
 * An UPDATE of the non-key columns. Its WHERE compares the key with NULL, so it matches no
 * row until real values are filled in.
 */
export function updateSql(dialect: Dialect, object: TemplateObject): string {
  const keys = object.columns.filter((column) => column.primary);
  const values = object.columns.filter((column) => !column.primary);
  const set = (values.length ? values : object.columns)
    .map((column, index, all) => "  " + quoteIdentifier(column.name, dialect) + " = NULL" + (index < all.length - 1 ? "," : "") + " -- " + typed(column))
    .join("\n");
  const where = keys.length
    ? keys.map((column) => quoteIdentifier(column.name, dialect) + " = NULL").join("\n  AND ")
    : "1 = 0";
  return (
    "-- Replace the NULL values. The WHERE clause matches no row until you do.\n" +
    "UPDATE " + name(object.path, dialect) + "\nSET\n" + set + "\nWHERE " + where + ";"
  );
}

export function distinctValuesSql(dialect: Dialect, path: readonly string[], column: string, limit: number): string {
  const count = Math.max(1, Math.min(5000, Math.floor(limit)));
  const quoted = quoteIdentifier(column, dialect);
  const top = dialect === "mssql" ? "TOP (" + count + ") " : "";
  return (
    "SELECT " + top + quoted + ", count(*) AS total\nFROM " + name(path, dialect) +
    "\nGROUP BY " + quoted + "\nORDER BY total DESC" + (dialect === "mssql" ? ";" : "\nLIMIT " + count + ";")
  );
}

/**
 * The exact definition where the engine can return one: MySQL's SHOW CREATE, SQLite's stored
 * SQL, PostgreSQL and SQL Server view definitions. Null means it has to be written from the
 * column list instead.
 */
export function definitionQuery(dialect: Dialect, object: TemplateObject): DefinitionQuery | null {
  const view = object.kind === "view";
  const last = object.path[object.path.length - 1];
  if (dialect === "mysql") return { sql: (view ? "SHOW CREATE VIEW " : "SHOW CREATE TABLE ") + name(object.path, dialect) + ";", cell: [0, 1] };
  if (dialect === "sqlite") {
    const schema = object.path.length > 1 ? quoteIdentifier(object.path[0], dialect) + "." : "";
    return { sql: "SELECT sql FROM " + schema + "sqlite_master WHERE name = " + literal(last) + ";", cell: [0, 0] };
  }
  if (!view) return null;
  if (dialect === "postgres")
    return {
      sql: "SELECT pg_get_viewdef(" + literal(name(object.path, dialect)) + "::regclass, true);",
      cell: [0, 0],
      prefix: "CREATE OR REPLACE VIEW " + name(object.path, dialect) + " AS\n",
    };
  return { sql: "SELECT OBJECT_DEFINITION(OBJECT_ID(N" + literal(name(object.path, dialect)) + "));", cell: [0, 0] };
}

/** CREATE TABLE from the explorer's column list; the comment says what it leaves out. */
export function createTableSql(dialect: Dialect, object: TemplateObject): string {
  const keys = object.columns.filter((column) => column.primary);
  const lines = object.columns.map(
    (column) => "  " + quoteIdentifier(column.name, dialect) + " " + column.dataType + (column.nullable === false ? " NOT NULL" : ""),
  );
  if (keys.length) lines.push("  PRIMARY KEY (" + keys.map((column) => quoteIdentifier(column.name, dialect)).join(", ") + ")");
  return (
    "-- Written from the column list: defaults, indexes, foreign keys and checks are not included.\n" +
    "CREATE TABLE " + name(object.path, dialect) + " (\n" + lines.join(",\n") + "\n);"
  );
}
