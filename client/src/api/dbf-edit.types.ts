// DBF tables edited in place in the desktop app (POST /dbf/edit/*). `file` is the dialog's token.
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
export interface DbfTableBody {
  file: string;
  encoding?: string;
}
export const DBF_CONFLICT = "The record was changed by another program. Reload it.";
