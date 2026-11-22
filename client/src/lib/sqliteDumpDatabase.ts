import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm-browser.wasm?url";
import type { LocalQueryResults } from "./localQueryResults";

export async function openSqliteDump(sql: string) {
  const sqlite = await initSqlJs({ locateFile: () => wasmUrl, useOldExtensionFunctions: false });
  const db = new sqlite.Database();
  try {
    db.run(sql);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    query(sql: string, output: LocalQueryResults) {
      for (const statement of db.iterateStatements(sql)) {
        const names = statement.getColumnNames();
        if (names.length) output.begin(names.map(name => ({ name, dataType: "" })));
        // sql.js supports exact 64-bit integers through an option its external typings omit.
        const get: (params: undefined, config: { useBigInt: true }) => (ReturnType<typeof statement.get>[number] | bigint)[] = statement.get.bind(statement);
        while (statement.step()) {
          if (output.wantsRow()) output.row(get(undefined, { useBigInt: true }));
        }
        const written = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i.test(statement.getSQL());
        output.finish(written ? String(db.getRowsModified()) : null, names.length > 0);
      }
    },
  };
}
