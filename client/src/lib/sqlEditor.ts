import type {
  EditorConnection,
  EditorConnectionBody,
  EditorEngine,
  QuerySet,
  SqlDialect,
} from "@/api/sql-editor.types";
export const ENGINE_PORTS: Record<EditorEngine, number> = {
  postgres: 5432,
  mysql: 3306,
  mssql: 1433,
  sqlite: 0,
};
export const ENGINE_NAMES: Record<EditorEngine, string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL / MariaDB",
  mssql: "SQL Server",
  sqlite: "SQLite",
};
export const isEditorEngine = (engine: string): engine is EditorEngine =>
  ["postgres", "mysql", "mssql", "sqlite"].includes(engine);
const SQLITE_TOKEN = /^sqlite-[0-9a-f]{32}$/;
/** What the gateway receives: a SQLite file is only its token (and the read-only flag). */
export function connectionBody(
  connection: EditorConnection,
  readOnly: boolean,
): EditorConnectionBody {
  if (connection.engine === "sqlite")
    return {
      engine: "sqlite",
      file: connection.file ?? "",
      ...(readOnly ? { readOnly: true } : {}),
    };
  const { file, fileName, ...server } = connection;
  void file;
  void fileName;
  return { ...server, engine: connection.engine };
}
/** "SQLite · shop.db" or "PostgreSQL · ann@db:5432". */
export function connectionLabel(
  connection: Omit<EditorConnection, "password">,
): string {
  return connection.engine === "sqlite"
    ? ENGINE_NAMES.sqlite + " · " + (connection.fileName ?? "")
    : ENGINE_NAMES[connection.engine] +
        " · " +
        connection.user +
        "@" +
        connection.host +
        ":" +
        connection.port;
}
let idCounter = 0;
export function editorId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    "sql-" +
      Date.now().toString(36) +
      "-" +
      (++idCounter).toString(36) +
      "-" +
      Math.random().toString(36).slice(2)
  );
}
const STORAGE = "data-migrator:sql-connections";
export type ConnectionProfile = {
  id: string;
  label: string;
  connection: Omit<EditorConnection, "password">;
  /** Refuse statements that change data or structure on this connection. */
  readOnly?: boolean;
};
export function safeConnection(
  value: unknown,
): Omit<EditorConnection, "password"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const c = value as Record<string, unknown>;
  if (c.engine === "sqlite")
    return typeof c.file === "string" &&
      SQLITE_TOKEN.test(c.file) &&
      typeof c.fileName === "string" &&
      c.fileName.trim() &&
      c.fileName.length <= 255
      ? {
          engine: "sqlite",
          host: "",
          port: 0,
          user: "",
          database: "main",
          encrypt: false,
          trustServerCertificate: false,
          file: c.file,
          fileName: c.fileName,
        }
      : null;
  if (
    typeof c.engine !== "string" ||
    !isEditorEngine(c.engine) ||
    typeof c.host !== "string" ||
    !c.host.trim() ||
    c.host.length > 255 ||
    typeof c.port !== "number" ||
    !Number.isInteger(c.port) ||
    c.port < 1 ||
    c.port > 65535 ||
    typeof c.user !== "string" ||
    c.user.length > 256 ||
    typeof c.database !== "string" ||
    c.database.length > 128
  )
    return null;
  return {
    engine: c.engine,
    host: c.host,
    port: c.port,
    user: c.user,
    database: c.database,
    encrypt: c.encrypt === true,
    trustServerCertificate: c.trustServerCertificate === true,
  };
}
export function loadConnections(): ConnectionProfile[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(STORAGE) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.slice(0, 30).flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const p = item as Record<string, unknown>,
        connection = safeConnection(p.connection);
      return connection &&
        typeof p.id === "string" &&
        typeof p.label === "string"
        ? [
            {
              id: p.id.slice(0, 64),
              label: p.label.slice(0, 256),
              connection,
              ...(p.readOnly === true ? { readOnly: true } : {}),
            },
          ]
        : [];
    });
  } catch {
    return [];
  }
}
export function saveConnections(profiles: ConnectionProfile[]): void {
  const safe = profiles.slice(0, 30).flatMap((p) => {
    const connection = safeConnection(p.connection);
    return connection
      ? [
          {
            id: p.id,
            label: p.label,
            connection,
            ...(p.readOnly ? { readOnly: true } : {}),
          },
        ]
      : [];
  });
  try {
    localStorage.setItem(STORAGE, JSON.stringify(safe));
  } catch {
    /* Keep in memory. */
  }
}
export function quoteIdentifier(value: string, engine: SqlDialect): string {
  if (engine === "mysql")
    return (
      String.fromCharCode(96) +
      value.replaceAll(
        String.fromCharCode(96),
        String.fromCharCode(96).repeat(2),
      ) +
      String.fromCharCode(96)
    );
  if (engine === "mssql") return "[" + value.replaceAll("]", "]]") + "]";
  return '"' + value.replaceAll('"', '""') + '"';
}
export function tableQuery(
  engine: EditorEngine,
  schema: string,
  table: string,
  limit: number,
): string {
  return selectFrom(engine, schema ? [schema, table] : [table], limit);
}
export function selectFrom(
  engine: SqlDialect,
  path: readonly string[],
  limit: number,
): string {
  const count = Math.max(1, Math.min(5000, Math.floor(limit)));
  const name = path.map((part) => quoteIdentifier(part, engine)).join(".");
  return engine === "mssql"
    ? "SELECT TOP (" + count + ") * FROM " + name + ";"
    : "SELECT * FROM " + name + " LIMIT " + count + ";";
}
export function resultCsv(set: QuerySet): string {
  const quote = (value: string | null) =>
    value === null ? "" : '"' + value.replaceAll('"', '""') + '"';
  return (
    "\ufeff" +
    [
      set.columns.map((c) => quote(c.name)).join(","),
      ...set.rows.map((row) => row.map(quote).join(",")),
    ].join("\r\n")
  );
}
export function downloadText(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const collator = new Intl.Collator(undefined, { numeric: true });
export function compareValues(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const number = /^(-?)(\d+)(?:\.(\d+))?$/;
  const x = number.exec(a),
    y = number.exec(b);
  if (x && y) {
    const ax = x[2].replace(/^0+(?=\d)/, ""),
      by = y[2].replace(/^0+(?=\d)/, "");
    const az = ax === "0" && !(x[3] ?? "").replaceAll("0", ""),
      bz = by === "0" && !(y[3] ?? "").replaceAll("0", "");
    const an = !!x[1] && !az,
      bn = !!y[1] && !bz;
    if (an !== bn) return an ? -1 : 1;
    const size = Math.max((x[3] ?? "").length, (y[3] ?? "").length);
    const result =
      ax.length - by.length ||
      ax.localeCompare(by) ||
      (x[3] ?? "")
        .padEnd(size, "0")
        .localeCompare((y[3] ?? "").padEnd(size, "0"));
    return an ? -result : result;
  }
  return collator.compare(a, b);
}
