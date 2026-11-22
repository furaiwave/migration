import { PGlite, protocol, types } from "@electric-sql/pglite";
import wasmUrl from "@electric-sql/pglite/pglite.wasm?url";
import initDbUrl from "@electric-sql/pglite/initdb.wasm?url";
import dataUrl from "@electric-sql/pglite/pglite.data?url";
import type { LocalQueryResults } from "./localQueryResults";
import { mysqlRestoreStatements } from "./mysqlDumpRestore";
import { DumpImportError, postgresDumpStatements } from "./sqlDump";

async function asset(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not load the local SQL engine.");
  return response;
}

async function wasm(url: string) {
  const response = await asset(url);
  if (response.headers.get("Content-Type") === "application/wasm") return WebAssembly.compileStreaming(response);
  return WebAssembly.compile(await response.arrayBuffer());
}

const typeNames = new Map<number, string>(Object.entries(types).flatMap(([type, oid]) =>
  typeof oid === "number" ? [[oid, type.toLowerCase()] as const] : [],
));

async function query(db: PGlite, sql: string, output?: LocalQueryResults) {
  const parser = new protocol.Parser();
  let hasColumns = false;
  let error: Error | undefined;
  await db.execProtocolRawStream(protocol.serialize.query(sql), {
    syncToFs: false,
    onRawData(chunk) {
      parser.parse(chunk, message => {
        if (message instanceof protocol.messages.DatabaseError) {
          error = message;
        } else if (output && message instanceof protocol.messages.RowDescriptionMessage) {
          output.begin(message.fields.map(field => ({ name: field.name, dataType: typeNames.get(field.dataTypeID) ?? "" })));
          hasColumns = true;
        } else if (output && message instanceof protocol.messages.DataRowMessage && output.wantsRow()) {
          output.row(message.fields);
        } else if (output && message instanceof protocol.messages.CommandCompleteMessage) {
          const affected = /^(?:INSERT|UPDATE|DELETE|MERGE|COPY|MOVE|FETCH)\b.* (\d+)$/.exec(message.text)?.[1] ?? null;
          output.finish(affected, hasColumns);
          hasColumns = false;
        }
      });
    },
  });
  if (error) throw error;
}

export async function openPostgresDump(sql: string, dialect: "postgres" | "mysql") {
  const [pgliteWasmModule, initdbWasmModule, fsBundle] = await Promise.all([
    wasm(wasmUrl), wasm(initDbUrl), asset(dataUrl).then(response => response.blob()),
  ]);
  const db = await PGlite.create({ pgliteWasmModule, initdbWasmModule, fsBundle });
  try {
    const statements = dialect === "mysql" ? mysqlRestoreStatements(sql) : postgresDumpStatements(sql);
    for (const statement of statements) {
      try {
        if (statement.data === undefined) await query(db, statement.sql);
        else await db.query(statement.sql, [], { blob: new Blob([statement.data]) });
      } catch (error) {
        const line = sql.slice(0, statement.at).split("\n").length;
        throw new DumpImportError(line, error);
      }
    }
    const searchPath = (await db.query<{ search_path: string }>("SHOW search_path")).rows[0]?.search_path;
    if (!searchPath) await db.exec("RESET search_path");
    return { query: (sql: string, output: LocalQueryResults) => query(db, sql, output) };
  } catch (error) {
    await db.close();
    throw error;
  }
}
