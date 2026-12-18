import type { SqlDialect } from "@/api/sql-editor.types";

/** One statement of a script: [from, to) covers its text without the separating semicolon. */
export interface SqlStatement {
  from: number;
  to: number;
  text: string;
}

/**
 * Splits a script on top-level semicolons. Quotes, quoted identifiers, comments and
 * PostgreSQL dollar quotes are skipped, so a semicolon inside them never ends a statement.
 * Statements that hold only whitespace and comments are left out.
 */
export function splitStatements(sql: string, dialect: SqlDialect): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const backslash = dialect === "mysql";
  let content = -1; // first character that is not whitespace or a comment
  let last = -1; // last such character
  const mark = (from: number, to: number) => {
    if (content < 0) content = from;
    last = to;
  };
  const push = () => {
    if (content >= 0) statements.push({ from: content, to: last + 1, text: sql.slice(content, last + 1) });
    content = last = -1;
  };
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end;
      continue;
    }
    if (c === "#" && dialect === "mysql") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? n : end;
      continue;
    }
    if (c === "/" && next === "*") {
      // PostgreSQL nests block comments; the other engines end at the first */.
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else if (dialect === "postgres" && sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else j++;
      }
      // MySQL runs /*! ... */ comments as code, so they belong to the statement.
      if (dialect === "mysql" && sql[i + 2] === "!") mark(i, j - 1);
      i = j;
      continue;
    }
    if (c === "'" || c === '"' || (c === "`" && dialect === "mysql")) {
      let j = i + 1;
      while (j < n) {
        if (backslash && sql[j] === "\\" && c !== "`") j += 2;
        else if (sql[j] === c) {
          if (sql[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      mark(i, Math.min(j, n - 1));
      i = j + 1;
      continue;
    }
    if (c === "[" && dialect === "mssql") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "]") {
          if (sql[j + 1] === "]") j += 2;
          else break;
        } else j++;
      }
      mark(i, Math.min(j, n - 1));
      i = j + 1;
      continue;
    }
    if (c === "$" && dialect === "postgres") {
      const tag = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 64));
      // A tag cannot follow an identifier character: x$1 or a$b$ are not dollar quotes.
      if (tag && !/[\w$]/.test(sql[i - 1] ?? "")) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        const stop = end < 0 ? n : end + tag[0].length;
        mark(i, stop - 1);
        i = stop;
        continue;
      }
    }
    if (c === ";") {
      push();
      i++;
      continue;
    }
    if (!/\s/.test(c)) mark(i, i);
    i++;
  }
  push();
  return statements;
}

/**
 * The statement the cursor belongs to, as in database IDEs: the one it is inside, or one
 * that ends earlier on the cursor's line, or else the next one, or else the last one.
 */
export function statementAt(sql: string, dialect: SqlDialect, position: number): SqlStatement | null {
  const statements = splitStatements(sql, dialect);
  let before: SqlStatement | null = null;
  for (const statement of statements) {
    // The semicolon right after a statement still counts as part of it.
    const end = sql[statement.to] === ";" ? statement.to + 1 : statement.to;
    if (position >= statement.from && position <= end) return statement;
    if (statement.to > position)
      return before && !sql.slice(before.to, position).includes("\n") ? before : statement;
    before = statement;
  }
  return before;
}
