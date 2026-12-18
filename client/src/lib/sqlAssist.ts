// Data and parsing behind the editor's typing help: snippets, function signatures and call context.
// No runtime imports, so tests can load it on its own.

export type AssistDialect = "postgres" | "mysql" | "mssql" | "sqlite";

export interface SqlSnippet {
  /** What to type; completion matches it like a word. */
  label: string;
  /** Short shape of the statement shown next to the label. */
  detail: string;
  /** Snippet body: ${name} fields are filled in order with Tab. */
  body: string;
}

export interface SqlFunction {
  name: string;
  args: readonly string[];
  returns?: string;
  /** Allows any number of trailing arguments like the last one. */
  variadic?: boolean;
}

type PerDialect<T> = T | Partial<Record<AssistDialect | "default", T>>;
interface SnippetSpec {
  label: string;
  detail: string;
  body: PerDialect<string>;
}

const limited: PerDialect<string> = {
  default: "SELECT ${*}\nFROM ${table}\nLIMIT 100;",
  mssql: "SELECT TOP (100) ${*}\nFROM ${table};",
};
const SNIPPET_SPECS: readonly SnippetSpec[] = [
  { label: "sel", detail: "SELECT … FROM … WHERE", body: "SELECT ${*}\nFROM ${table}\nWHERE ${condition};" },
  { label: "selt", detail: "SELECT … LIMIT / TOP", body: limited },
  { label: "cnt", detail: "SELECT count(*)", body: "SELECT count(*)\nFROM ${table};" },
  { label: "dist", detail: "SELECT DISTINCT", body: "SELECT DISTINCT ${column}\nFROM ${table}\nORDER BY ${column};" },
  {
    label: "grp",
    detail: "GROUP BY … HAVING",
    body: "SELECT ${column}, count(*) AS total\nFROM ${table}\nGROUP BY ${column}\nHAVING count(*) > 1\nORDER BY total DESC;",
  },
  {
    label: "dup",
    detail: "Duplicate values",
    body: "SELECT ${column}, count(*) AS copies\nFROM ${table}\nGROUP BY ${column}\nHAVING count(*) > 1;",
  },
  { label: "join", detail: "SELECT … JOIN … ON", body: "SELECT ${*}\nFROM ${a}\nJOIN ${b} ON ${b}.${id} = ${a}.${b_id};" },
  { label: "ljoin", detail: "SELECT … LEFT JOIN … ON", body: "SELECT ${*}\nFROM ${a}\nLEFT JOIN ${b} ON ${b}.${id} = ${a}.${b_id};" },
  { label: "exists", detail: "WHERE EXISTS (…)", body: "WHERE EXISTS (\n  SELECT 1\n  FROM ${table}\n  WHERE ${condition}\n)" },
  { label: "case", detail: "CASE WHEN … END", body: "CASE\n  WHEN ${condition} THEN ${result}\n  ELSE ${other}\nEND" },
  {
    label: "rown",
    detail: "ROW_NUMBER() OVER (…)",
    body: "ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY ${order_column}) AS ${row_number}",
  },
  { label: "cte", detail: "WITH … AS (…)", body: "WITH ${name} AS (\n  ${query}\n)\nSELECT * FROM ${name};" },
  {
    label: "rcte",
    detail: "WITH RECURSIVE",
    body: {
      default:
        "WITH RECURSIVE ${tree} AS (\n  SELECT ${id}, ${parent_id}, 1 AS depth\n  FROM ${table}\n  WHERE ${parent_id} IS NULL\n  UNION ALL\n  SELECT c.${id}, c.${parent_id}, t.depth + 1\n  FROM ${table} c\n  JOIN ${tree} t ON c.${parent_id} = t.${id}\n)\nSELECT * FROM ${tree};",
      mssql:
        "WITH ${tree} AS (\n  SELECT ${id}, ${parent_id}, 1 AS depth\n  FROM ${table}\n  WHERE ${parent_id} IS NULL\n  UNION ALL\n  SELECT c.${id}, c.${parent_id}, t.depth + 1\n  FROM ${table} c\n  JOIN ${tree} t ON c.${parent_id} = t.${id}\n)\nSELECT * FROM ${tree};",
    },
  },
  { label: "ins", detail: "INSERT INTO … VALUES", body: "INSERT INTO ${table} (${columns})\nVALUES (${values});" },
  { label: "inss", detail: "INSERT INTO … SELECT", body: "INSERT INTO ${table} (${columns})\nSELECT ${columns}\nFROM ${source}\nWHERE ${condition};" },
  {
    label: "ups",
    detail: "Insert or update",
    body: {
      default:
        "INSERT INTO ${table} (${id}, ${column})\nVALUES (${value_id}, ${value})\nON CONFLICT (${id}) DO UPDATE\nSET ${column} = excluded.${column};",
      mysql:
        "INSERT INTO ${table} (${id}, ${column})\nVALUES (${value_id}, ${value})\nON DUPLICATE KEY UPDATE ${column} = VALUES(${column});",
      mssql:
        "MERGE ${table} AS target\nUSING (VALUES (${value_id}, ${value})) AS source (${id}, ${column})\nON target.${id} = source.${id}\nWHEN MATCHED THEN UPDATE SET ${column} = source.${column}\nWHEN NOT MATCHED THEN INSERT (${id}, ${column}) VALUES (source.${id}, source.${column});",
    },
  },
  { label: "upd", detail: "UPDATE … SET … WHERE", body: "UPDATE ${table}\nSET ${column} = ${value}\nWHERE ${condition};" },
  { label: "del", detail: "DELETE FROM … WHERE", body: "DELETE FROM ${table}\nWHERE ${condition};" },
  {
    label: "tx",
    detail: "Transaction",
    body: {
      default: "BEGIN;\n${statements}\nCOMMIT;",
      mysql: "START TRANSACTION;\n${statements}\nCOMMIT;",
      mssql: "BEGIN TRANSACTION;\n${statements}\nCOMMIT TRANSACTION;",
    },
  },
  {
    label: "crt",
    detail: "CREATE TABLE",
    body: {
      default: "CREATE TABLE ${name} (\n  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,\n  ${column} ${text} NOT NULL\n);",
      mysql: "CREATE TABLE ${name} (\n  id BIGINT AUTO_INCREMENT PRIMARY KEY,\n  ${column} ${VARCHAR(255)} NOT NULL\n);",
      mssql: "CREATE TABLE ${name} (\n  id BIGINT IDENTITY(1,1) PRIMARY KEY,\n  ${column} ${NVARCHAR(255)} NOT NULL\n);",
      sqlite: "CREATE TABLE ${name} (\n  id INTEGER PRIMARY KEY,\n  ${column} ${TEXT} NOT NULL\n);",
    },
  },
  {
    label: "addc",
    detail: "ALTER TABLE … ADD",
    body: { default: "ALTER TABLE ${table}\nADD COLUMN ${column} ${type};", mssql: "ALTER TABLE ${table}\nADD ${column} ${type};" },
  },
  { label: "idx", detail: "CREATE INDEX", body: "CREATE INDEX ${name}\nON ${table} (${columns});" },
  {
    label: "cols",
    detail: "Columns of a table",
    body: {
      default:
        "SELECT column_name, data_type, is_nullable\nFROM information_schema.columns\nWHERE table_name = '${table}'\nORDER BY ordinal_position;",
      sqlite: "SELECT name, type, \"notnull\", pk\nFROM pragma_table_info('${table}');",
    },
  },
];

function pick<T>(value: PerDialect<T>, dialect: AssistDialect): T {
  if (typeof value !== "object" || value === null) return value as T;
  const options = value as Partial<Record<AssistDialect | "default", T>>;
  return (options[dialect] ?? options.default) as T;
}

/** Snippets for one dialect, with bodies that use its syntax. */
export function snippetsFor(dialect: AssistDialect): SqlSnippet[] {
  return SNIPPET_SPECS.map((spec) => ({ label: spec.label, detail: spec.detail, body: pick(spec.body, dialect) }));
}

/** The text a snippet inserts once its fields keep their names. */
export function snippetPreview(body: string): string {
  return body.replace(/\$\{([^}]*)\}/g, "$1");
}

const COMMON: readonly SqlFunction[] = [
  { name: "COUNT", args: ["expression"], returns: "bigint" },
  { name: "SUM", args: ["expression"] },
  { name: "AVG", args: ["expression"] },
  { name: "MIN", args: ["expression"] },
  { name: "MAX", args: ["expression"] },
  { name: "COALESCE", args: ["value", "fallback"], variadic: true },
  { name: "NULLIF", args: ["value", "equal_to"] },
  { name: "CAST", args: ["value AS type"] },
  { name: "UPPER", args: ["text"], returns: "text" },
  { name: "LOWER", args: ["text"], returns: "text" },
  { name: "TRIM", args: ["text"], returns: "text" },
  { name: "LTRIM", args: ["text"], returns: "text" },
  { name: "RTRIM", args: ["text"], returns: "text" },
  { name: "REPLACE", args: ["text", "search", "replacement"], returns: "text" },
  { name: "ROUND", args: ["number", "decimals"] },
  { name: "ABS", args: ["number"] },
  { name: "FLOOR", args: ["number"] },
  { name: "CEILING", args: ["number"] },
  { name: "ROW_NUMBER", args: [], returns: "bigint" },
  { name: "RANK", args: [], returns: "bigint" },
  { name: "DENSE_RANK", args: [], returns: "bigint" },
  { name: "LAG", args: ["value", "offset", "default"] },
  { name: "LEAD", args: ["value", "offset", "default"] },
];
const BY_DIALECT: Record<AssistDialect, readonly SqlFunction[]> = {
  postgres: [
    { name: "NOW", args: [], returns: "timestamptz" },
    { name: "DATE_TRUNC", args: ["field", "source"], returns: "timestamp" },
    { name: "EXTRACT", args: ["field FROM source"], returns: "numeric" },
    { name: "TO_CHAR", args: ["value", "format"], returns: "text" },
    { name: "TO_DATE", args: ["text", "format"], returns: "date" },
    { name: "AGE", args: ["timestamp", "since"], returns: "interval" },
    { name: "LENGTH", args: ["text"], returns: "integer" },
    { name: "SUBSTRING", args: ["text FROM start FOR count"], returns: "text" },
    { name: "CONCAT", args: ["value", "value"], returns: "text", variadic: true },
    { name: "CONCAT_WS", args: ["separator", "value", "value"], returns: "text", variadic: true },
    { name: "SPLIT_PART", args: ["text", "delimiter", "index"], returns: "text" },
    { name: "STRING_AGG", args: ["value", "separator"], returns: "text" },
    { name: "ARRAY_AGG", args: ["value"], returns: "array" },
    { name: "JSONB_BUILD_OBJECT", args: ["key", "value"], returns: "jsonb", variadic: true },
    { name: "JSONB_AGG", args: ["value"], returns: "jsonb" },
    { name: "GREATEST", args: ["value", "value"], variadic: true },
    { name: "LEAST", args: ["value", "value"], variadic: true },
    { name: "GEN_RANDOM_UUID", args: [], returns: "uuid" },
    { name: "GENERATE_SERIES", args: ["start", "stop", "step"], returns: "setof" },
    { name: "PG_SIZE_PRETTY", args: ["bytes"], returns: "text" },
    { name: "PG_TOTAL_RELATION_SIZE", args: ["relation"], returns: "bigint" },
  ],
  mysql: [
    { name: "NOW", args: [], returns: "datetime" },
    { name: "CURDATE", args: [], returns: "date" },
    { name: "DATE_FORMAT", args: ["date", "format"], returns: "varchar" },
    { name: "DATE_ADD", args: ["date", "INTERVAL n unit"], returns: "datetime" },
    { name: "DATEDIFF", args: ["end", "start"], returns: "int" },
    { name: "TIMESTAMPDIFF", args: ["unit", "start", "end"], returns: "bigint" },
    { name: "LENGTH", args: ["text"], returns: "int" },
    { name: "CHAR_LENGTH", args: ["text"], returns: "int" },
    { name: "SUBSTRING", args: ["text", "start", "count"], returns: "varchar" },
    { name: "CONCAT", args: ["value", "value"], returns: "varchar", variadic: true },
    { name: "CONCAT_WS", args: ["separator", "value", "value"], returns: "varchar", variadic: true },
    { name: "GROUP_CONCAT", args: ["value ORDER BY … SEPARATOR ','"], returns: "text" },
    { name: "IFNULL", args: ["value", "fallback"] },
    { name: "IF", args: ["condition", "then", "else"] },
    { name: "JSON_EXTRACT", args: ["json", "path"], returns: "json" },
    { name: "JSON_OBJECT", args: ["key", "value"], returns: "json", variadic: true },
    { name: "GREATEST", args: ["value", "value"], variadic: true },
    { name: "LEAST", args: ["value", "value"], variadic: true },
    { name: "UUID", args: [], returns: "char(36)" },
    { name: "LAST_INSERT_ID", args: [], returns: "bigint" },
  ],
  mssql: [
    { name: "GETDATE", args: [], returns: "datetime" },
    { name: "SYSDATETIME", args: [], returns: "datetime2" },
    { name: "DATEADD", args: ["part", "number", "date"], returns: "datetime" },
    { name: "DATEDIFF", args: ["part", "start", "end"], returns: "int" },
    { name: "FORMAT", args: ["value", "format", "culture"], returns: "nvarchar" },
    { name: "CONVERT", args: ["type", "value", "style"] },
    { name: "TRY_CONVERT", args: ["type", "value", "style"] },
    { name: "TRY_CAST", args: ["value AS type"] },
    { name: "LEN", args: ["text"], returns: "int" },
    { name: "SUBSTRING", args: ["text", "start", "count"], returns: "nvarchar" },
    { name: "CHARINDEX", args: ["search", "text", "start"], returns: "int" },
    { name: "CONCAT", args: ["value", "value"], returns: "nvarchar", variadic: true },
    { name: "STRING_AGG", args: ["value", "separator"], returns: "nvarchar" },
    { name: "ISNULL", args: ["value", "fallback"] },
    { name: "IIF", args: ["condition", "then", "else"] },
    { name: "JSON_VALUE", args: ["json", "path"], returns: "nvarchar" },
    { name: "NEWID", args: [], returns: "uniqueidentifier" },
    { name: "SCOPE_IDENTITY", args: [], returns: "numeric" },
    { name: "OBJECT_ID", args: ["name"], returns: "int" },
  ],
  sqlite: [
    { name: "DATE", args: ["time", "modifier"], returns: "text", variadic: true },
    { name: "DATETIME", args: ["time", "modifier"], returns: "text", variadic: true },
    { name: "STRFTIME", args: ["format", "time", "modifier"], returns: "text", variadic: true },
    { name: "JULIANDAY", args: ["time"], returns: "real" },
    { name: "LENGTH", args: ["text"], returns: "integer" },
    { name: "SUBSTR", args: ["text", "start", "count"], returns: "text" },
    { name: "INSTR", args: ["text", "search"], returns: "integer" },
    { name: "GROUP_CONCAT", args: ["value", "separator"], returns: "text" },
    { name: "IFNULL", args: ["value", "fallback"] },
    { name: "IIF", args: ["condition", "then", "else"] },
    { name: "PRINTF", args: ["format", "value"], returns: "text", variadic: true },
    { name: "JSON_EXTRACT", args: ["json", "path"], variadic: true },
    { name: "TYPEOF", args: ["value"], returns: "text" },
    { name: "RANDOM", args: [], returns: "integer" },
  ],
};

/** Common functions of a dialect, by upper-case name. */
export function functionsFor(dialect: AssistDialect): Map<string, SqlFunction> {
  const found = new Map<string, SqlFunction>();
  for (const fn of [...COMMON, ...BY_DIALECT[dialect]]) found.set(fn.name, fn);
  return found;
}

/** "NAME(a, b, …) → type": the argument list, optionally with one argument picked out. */
export function signatureParts(fn: SqlFunction): { name: string; args: string[]; returns?: string } {
  const args = fn.variadic ? [...fn.args, "…"] : [...fn.args];
  return { name: fn.name, args, returns: fn.returns };
}
export function signature(fn: SqlFunction): string {
  const parts = signatureParts(fn);
  return parts.name + "(" + parts.args.join(", ") + ")" + (parts.returns ? " → " + parts.returns : "");
}

/** Which argument of a variadic or fixed signature an index lands on. */
export function argumentSlot(fn: SqlFunction, index: number): number {
  if (index < fn.args.length) return index;
  return fn.variadic ? fn.args.length - 1 : -1;
}

export interface CallContext {
  /** Function name as typed. */
  name: string;
  /** Zero-based argument the position is in. */
  argument: number;
  /** Offset of the name. */
  from: number;
}

const NOT_CALLS = new Set([
  "IN", "VALUES", "AS", "ON", "USING", "EXISTS", "OVER", "AND", "OR", "NOT", "WHERE", "FROM", "JOIN",
  "SELECT", "INTO", "TABLE", "KEY", "WITH", "ANY", "ALL", "SOME", "CHECK", "DEFAULT", "REFERENCES",
]);

/**
 * The innermost function call around a position: the name before its "(" and
 * how many top-level commas precede the position. Strings, quoted identifiers
 * and comments are skipped so their brackets and commas do not count.
 */
export function callAt(text: string, pos: number, dialect: AssistDialect, window = 20_000): CallContext | null {
  const start = Math.max(0, pos - window);
  const stack: { open: number; commas: number }[] = [];
  let i = start;
  while (i < pos) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      const end = text.indexOf("\n", i);
      if (end < 0 || end >= pos) return null;
      i = end + 1;
      continue;
    }
    if (ch === "#" && dialect === "mysql") {
      const end = text.indexOf("\n", i);
      if (end < 0 || end >= pos) return null;
      i = end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0 || end + 2 > pos) return null;
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "[" && dialect === "mssql")) {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      for (; j < pos; j++) {
        if (dialect === "mysql" && text[j] === "\\" && ch !== "`") j++;
        else if (text[j] === close) {
          if (text[j + 1] === close) j++;
          else break;
        }
      }
      if (j >= pos) return null; // Inside a string or a quoted name.
      i = j + 1;
      continue;
    }
    if (ch === "$" && dialect === "postgres") {
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 64));
      if (tag) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        if (end < 0 || end + tag[0].length > pos) return null;
        i = end + tag[0].length;
        continue;
      }
    }
    if (ch === "(") stack.push({ open: i, commas: 0 });
    else if (ch === ")") stack.pop();
    else if (ch === "," && stack.length) stack[stack.length - 1].commas++;
    else if (ch === ";") stack.length = 0;
    i++;
  }
  const top = stack.at(-1);
  if (!top) return null;
  let end = top.open;
  while (end > start && /\s/.test(text[end - 1])) end--;
  let from = end;
  while (from > start && /[\w$]/.test(text[from - 1])) from--;
  const name = text.slice(from, end);
  if (!name || /^\d/.test(name) || NOT_CALLS.has(name.toUpperCase())) return null;
  return { name, argument: top.commas, from };
}
