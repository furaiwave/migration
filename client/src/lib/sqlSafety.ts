// Which statements of a script change data or structure, and which of those are hard to take back.
// A guard against accidents, not a security boundary: the database's permissions still decide.
import { splitStatements } from "./sqlStatements";

type Dialect = "postgres" | "mysql" | "mssql" | "sqlite";

export type Danger = "drop" | "truncate" | "delete-all" | "update-all";
export interface StatementRisk {
  /** One-based position of the statement in the script. */
  index: number;
  /** The statement's start, shortened for messages. */
  preview: string;
  /** Changes data, structure, permissions or server state. */
  writes: boolean;
  danger?: Danger;
}

interface Word {
  text: string;
  depth: number;
}

/** Upper-case words outside strings, quoted names and comments, with their bracket depth. */
export function codeWords(sql: string, dialect: Dialect): Word[] {
  const words: Word[] = [];
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if ((ch === "-" && next === "-") || (ch === "#" && dialect === "mysql")) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? sql.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "[" && dialect === "mssql")) {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (dialect === "mysql" && sql[j] === "\\" && ch !== "`") j++;
        else if (sql[j] === close) {
          if (sql[j + 1] === close) j++;
          else break;
        }
      }
      // A quoted name still counts as a word, so "FROM [t]" keeps its table.
      if (ch !== "'") words.push({ text: "\0NAME", depth });
      i = j + 1;
      continue;
    }
    if (ch === "$" && dialect === "postgres") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? sql.length : end + tag[0].length;
        continue;
      }
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[\w$]/.test(sql[j])) j++;
      words.push({ text: sql.slice(i, j).toUpperCase(), depth });
      i = j;
      continue;
    }
    i++;
  }
  return words;
}

const WRITES = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "UPSERT", "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME",
  "GRANT", "REVOKE", "DENY", "COMMENT", "COPY", "CALL", "EXEC", "EXECUTE", "DO", "VACUUM", "REINDEX", "CLUSTER",
  "REFRESH", "LOCK", "IMPORT", "LOAD", "OPTIMIZE", "ANALYZE", "SECURITY", "BACKUP", "RESTORE", "DBCC", "KILL",
  "SHUTDOWN", "ATTACH", "DETACH", "REASSIGN", "BULK", "FLUSH", "PURGE", "INSTALL", "UNINSTALL", "REPAIR",
  "CHECKPOINT", "RECONFIGURE", "ENABLE", "DISABLE",
]);
/** T-SQL control flow: what it runs is in the words that follow. */
const CONTROL = new Set(["IF", "WHILE", "BEGIN", "ELSE", "END", "TRY", "CATCH", "DECLARE"]);
/** T-SQL statements that do not change anything; any other first word may be a procedure call. */
const MSSQL_READS = new Set([
  "SELECT", "WITH", "SET", "USE", "PRINT", "COMMIT", "ROLLBACK", "SAVE", "WAITFOR", "RAISERROR", "THROW",
  "FETCH", "OPEN", "CLOSE", "DEALLOCATE", "RETURN", "BREAK", "CONTINUE", "GOTO", "GO", "EXPLAIN",
]);
/** Words before UPDATE or DELETE that make it part of another clause, not a statement of its own. */
const CLAUSE_LEAD = new Set(["FOR", "DO", "KEY", "ON", "BEFORE", "AFTER", "OF", "INSTEAD"]);
/** Words that start the next statement inside a block, ending the reach of a WHERE search. */
const NEXT_STATEMENT = new Set([
  "ELSE", "END", "BEGIN", "IF", "WHILE", "INSERT", "UPDATE", "DELETE", "MERGE", "SELECT", "DROP", "TRUNCATE",
  "CREATE", "ALTER", "EXEC", "EXECUTE",
]);

/**
 * The first hard-to-undo statement anywhere in the words: a DROP or TRUNCATE, or an UPDATE or
 * DELETE with no WHERE of its own (inside a CTE, an IF branch or a BEGIN … END block).
 */
function nestedDanger(words: Word[]): Danger | undefined {
  for (let k = 0; k < words.length; k++) {
    const { text, depth } = words[k];
    const lead = words[k - 1]?.text ?? "";
    if (text === "DROP" && lead !== "ON") return "drop";
    if (text === "TRUNCATE") return "truncate";
    if ((text !== "DELETE" && text !== "UPDATE") || CLAUSE_LEAD.has(lead)) continue;
    let bounded = false;
    for (let j = k + 1; j < words.length && words[j].depth >= depth; j++) {
      if (words[j].depth !== depth) continue;
      if (words[j].text === "WHERE") {
        bounded = true;
        break;
      }
      if (NEXT_STATEMENT.has(words[j].text)) break;
    }
    if (!bounded) return text === "DELETE" ? "delete-all" : "update-all";
  }
  return undefined;
}
const EXPLAIN_OPTIONS = new Set(["ANALYZE", "ANALYSE", "VERBOSE", "BUFFERS", "FORMAT", "JSON", "TREE", "TRADITIONAL"]);
const DATA_CHANGES = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE"]);

function classify(words: Word[], dialect: Dialect): { writes: boolean; danger?: Danger } {
  const top = words.filter((word) => word.depth === 0);
  const first = top[0]?.text;
  if (!first) return { writes: false };
  if (first === "EXPLAIN") {
    // EXPLAIN ANALYZE runs the statement it explains; a plain EXPLAIN only plans it.
    if (!words.some((w) => w.text === "ANALYZE" || w.text === "ANALYSE")) return { writes: false };
    return classify(top.slice(1).filter((w) => !EXPLAIN_OPTIONS.has(w.text)), dialect);
  }
  if (first === "WITH") {
    // A data-modifying CTE or a WITH … INSERT/UPDATE/DELETE writes; a plain WITH … SELECT reads.
    // A CTE that deletes or updates without WHERE empties or rewrites the table like the main statement would.
    const writes = words.some((w) => DATA_CHANGES.has(w.text));
    return { writes, danger: writes ? nestedDanger(words) : undefined };
  }
  if (CONTROL.has(first)) {
    // IF … DROP TABLE, BEGIN … DELETE … END: the block writes if anything inside it does.
    const writes = words.some((w) => WRITES.has(w.text));
    return { writes, danger: writes ? nestedDanger(words) : undefined };
  }
  if (first === "SELECT") {
    // SELECT … INTO creates a table in PostgreSQL and SQL Server; in MySQL it fills variables or writes a file.
    const into = top.findIndex((w) => w.text === "INTO");
    if (into < 0) return { writes: false };
    if (dialect === "mysql") return { writes: ["OUTFILE", "DUMPFILE"].includes(top[into + 1]?.text ?? "") };
    return { writes: dialect !== "sqlite" };
  }
  if (first === "SET") return { writes: false };
  if (WRITES.has(first)) return { writes: true, danger: dangerOf(first, top) };
  // In a T-SQL batch a statement may be a bare procedure call (sp_rename 'a', 'b'), which can do anything.
  if (dialect === "mssql" && !MSSQL_READS.has(first)) return { writes: true };
  return { writes: false };
}

function dangerOf(first: string, top: Word[]): Danger | undefined {
  if (first === "DROP") return "drop";
  if (first === "TRUNCATE") return "truncate";
  if (first === "ALTER" && top.some((w) => w.text === "DROP")) return "drop";
  const where = top.some((w) => w.text === "WHERE");
  // "DELETE … WHERE CURRENT OF cursor" and limited deletes are still bounded; only no WHERE at all is flagged.
  if (first === "DELETE" && !where) return "delete-all";
  if (first === "UPDATE" && !where) return "update-all";
  return undefined;
}

/** Statements that change something, in script order; read-only statements are left out. */
export function scriptRisks(sql: string, dialect: Dialect): StatementRisk[] {
  const risks: StatementRisk[] = [];
  splitStatements(sql, dialect).forEach((statement, index) => {
    const { writes, danger } = classify(codeWords(statement.text, dialect), dialect);
    if (!writes) return;
    const flat = statement.text.replace(/\s+/g, " ").trim();
    risks.push({ index: index + 1, preview: flat.length > 90 ? flat.slice(0, 89) + "…" : flat, writes, danger });
  });
  return risks;
}

/**
 * A statement sent ahead of the script on engines that can refuse writes themselves, so a
 * read-only connection holds even for statements the classifier misses.
 */
export function readOnlyPrefix(dialect: Dialect): string | null {
  if (dialect === "postgres") return "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;\n";
  if (dialect === "mysql") return "SET SESSION TRANSACTION READ ONLY;\n";
  return null;
}
