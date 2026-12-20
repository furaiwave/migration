// DBF tables edited in place in the desktop app (POST /dbf/edit/*). A table is named by the file
// dialog's token, or by a saved folder's token and the table's file name inside it.
export interface DbfEditField {
  name: string;
  type: string;
  length: number;
  decimals: number;
  editable: boolean;
  /** Why the field is read-only, in English; null when it can be edited. */
  reason: string | null;
}
export interface DbfEditTable {
  name: string;
  encoding: string;
  recordCount: number;
  fields: DbfEditField[];
  indexFiles: string[];
  memoFile: string | null;
  canAppend: boolean;
  appendReason: string | null;
  canDelete: boolean;
  /** Why records cannot be deleted or restored, in English; null when they can. */
  deleteReason: string | null;
  /** A warning to show above the table, in English, or null. */
  notice: string | null;
}
export interface DbfEditRow {
  recno: number;
  deleted: boolean;
  version: string;
  values: Record<string, string | null>;
}
export type DbfDeletedFilter = "live" | "deleted" | "all";
export type DbfTableBody =
  | { file: string; encoding?: string }
  | { folder: string; table: string; encoding?: string };
export interface DbfFolderTable {
  name: string;
  size: number;
  /** ISO time of the last change on disk. */
  modified: string;
  /** From the table header; null when the file is not a readable DBF table. */
  records: number | null;
  /** A memo file (FPT or DBT) sits beside it. */
  memo: boolean;
}
export interface DbfFolderListing {
  name: string;
  tables: DbfFolderTable[];
}
export const DBF_CONFLICT = "The record was changed by another program. Reload it.";
