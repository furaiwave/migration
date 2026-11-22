import { LocalQueryResults } from "./localQueryResults";
import { DumpImportError, readSqlDump } from "./sqlDump";
import type { DumpQueryRequest, DumpQueryResponse } from "./sqlDumpQuery";

let database: { query(sql: string, results: LocalQueryResults): void | Promise<void> } | undefined;
const send = (response: DumpQueryResponse) => self.postMessage(response);

self.onmessage = async ({ data }: MessageEvent<DumpQueryRequest>) => {
  if (!database) {
    try {
      const sql = await readSqlDump(data.file);
      database = data.dialect === "sqlite"
        ? await (await import("./sqliteDumpDatabase")).openSqliteDump(sql)
        : await (await import("./postgresDumpDatabase")).openPostgresDump(sql, data.dialect);
      send({ type: "ready" });
    } catch (error) {
      send({
        type: "import-error",
        detail: error instanceof Error ? error.message.slice(0, 512) : "",
        line: error instanceof DumpImportError ? error.line : undefined,
      });
      return;
    }
  }
  const started = performance.now();
  const output = new LocalQueryResults(data.limit);
  try {
    await database.query(data.sql, output);
  } catch (error) {
    const fields = error as { code?: string; position?: string };
    output.report.error = {
      message: error instanceof Error ? error.message.slice(0, 512) : "Local SQL execution failed.",
      code: fields?.code ?? null,
      position: Number(fields?.position) || null,
    };
  }
  output.report.elapsedMs = Math.round(performance.now() - started);
  send({ type: "report", report: output.report });
};
