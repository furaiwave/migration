// What the desktop app's preload script exposes; absent in a browser.
export type UpdateStatus = "unsupported" | "idle" | "checking" | "available" | "latest" | "downloading" | "ready" | "error";
export interface UpdateState {
  status: UpdateStatus;
  /** Installed version. */
  current: string;
  /** The version that was found or downloaded. */
  version?: string;
  percent?: number;
  error?: string;
}
export interface DesktopBridge {
  updates: {
    get(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    download(): Promise<UpdateState>;
    install(): Promise<UpdateState>;
    onChange(listener: (state: UpdateState) => void): () => void;
  };
  /** SQLite file dialogs; the page only ever receives a token and the file name. */
  files?: {
    openSqlite(): Promise<SqliteFileChoice | null>;
    createSqlite(): Promise<SqliteFileChoice | null>;
    /** A DBF table to edit in place; absent in builds before DBF editing. */
    openDbf?(): Promise<SqliteFileChoice | null>;
    showDbfBackups?(): Promise<void>;
    /** Folders of DBF tables kept like connections; absent in builds before DBF folders. */
    addDbfFolder?(): Promise<SqliteFileChoice | null>;
    listDbfFolders?(): Promise<SqliteFileChoice[]>;
    showDbfFolder?(token: string): Promise<void>;
    forgetDbfFolder?(token: string): Promise<boolean>;
  };
}
export interface SqliteFileChoice {
  token: string;
  name: string;
}
declare global {
  interface Window {
    dataMigratorDesktop?: DesktopBridge;
  }
}
export function desktopBridge(): DesktopBridge | undefined {
  return typeof window === "undefined" ? undefined : window.dataMigratorDesktop;
}
/** SQLite files work only in the desktop app, where the server can open the chosen file. */
export function sqliteAvailable(): boolean {
  return !!desktopBridge()?.files;
}
/** DBF tables are edited in place only in the desktop app, where the server can open the chosen file. */
export function dbfEditAvailable(): boolean {
  return !!desktopBridge()?.files?.openDbf;
}
/** Whether this desktop build keeps folders of DBF tables. */
export function dbfFoldersAvailable(): boolean {
  return !!desktopBridge()?.files?.listDbfFolders;
}
export const RELEASES_URL = "https://github.com/furaiwave/migration/releases/latest";
