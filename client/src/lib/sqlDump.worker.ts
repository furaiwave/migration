import { parseSqlDump, readSqlDump, type DumpDialect } from "./sqlDump";

type DumpRequest = { file: File; dialect?: DumpDialect | "auto" };

self.onmessage = async (event: MessageEvent<File | DumpRequest>) => {
  try {
    const request: DumpRequest = "file" in event.data ? event.data : { file: event.data };
    const { file, dialect } = request;
    const sql = await readSqlDump(file);
    self.postMessage({ schema: parseSqlDump(sql, dialect === "auto" ? undefined : dialect) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Could not read SQL dump." });
  }
};
