export type EditorEngine = "postgres" | "mysql" | "mssql";
export type SqlDialect = EditorEngine | "sqlite";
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
}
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
