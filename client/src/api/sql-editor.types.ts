export type EditorEngine = "postgres" | "mysql" | "mssql" | "sqlite";
export type SqlDialect = EditorEngine;
export type SqlExplorerSource = "database" | "dump";
export interface SqlExplorerState {
  source: SqlExplorerSource;
  panel: "schema" | "history";
}
export interface EditorConnection {
  engine: EditorEngine;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** SQLite: the desktop app's token for a file the person chose; never a path. */
  file?: string;
  /** SQLite: the chosen file's name, for labels. */
  fileName?: string;
}
/** What the gateway receives for a SQLite file: its token, never a path. */
export interface SqliteConnectionBody {
  engine: "sqlite";
  file: string;
  readOnly?: boolean;
}
/** A server connection as sent; its engine is never SQLite. */
export type ServerConnectionBody = Omit<
  EditorConnection,
  "engine" | "file" | "fileName"
> & {
  engine: Exclude<EditorEngine, "sqlite">;
};
export type EditorConnectionBody = SqliteConnectionBody | ServerConnectionBody;
export interface QueryColumn {
  name: string;
  dataType: string;
}
export interface QuerySet {
  columns: QueryColumn[];
  rows: (string | null)[][];
  affectedRows: string | null;
  rowCount: number;
  truncated: boolean;
  clipped: boolean;
}
export interface QueryReport {
  connector: "rust" | "wasm";
  elapsedMs: number;
  truncated: boolean;
  error: {
    message: string;
    code: string | null;
    position: number | null;
  } | null;
  sets: QuerySet[];
}
