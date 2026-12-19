import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Plus,
  RefreshCw,
  Save,
  TableProperties,
  Trash2,
  Undo2,
} from "lucide-react";
import { translate as t, useLanguage } from "@/i18n";
import { apiRequest, ApiError } from "@/client/client";
import { errorMessage } from "@/lib/errors";
import { desktopBridge, dbfEditAvailable } from "@/lib/desktopBridge";
import { useSessionState } from "@/state/hooks";
import {
  DBF_CONFLICT,
  type DbfDeletedFilter,
  type DbfEditField,
  type DbfEditRow,
  type DbfEditTable,
} from "@/api/dbf-edit.types";
import { Button } from "./ui/button";

const PAGE = 100;
const ENCODINGS = ["cp866", "windows-1251", "koi8-r", "cp437", "cp850", "cp852", "windows-1250", "windows-1252", "utf-8"];

/** Server reasons and errors are English sentences; the fixed ones are translated, field names kept. */
function reasonText(reason: string): string {
  const index = /^Used by index (.+)$/.exec(reason);
  return index ? t("Used by index {0}", [index[1]]) : t(reason);
}

/** What the input expects, in the form the reader shows values. */
function hint(field: DbfEditField): string {
  switch (field.type) {
    case "C":
      return t("text, {0} bytes", [field.length]);
    case "N":
    case "F":
      return field.decimals
        ? t("number, {0} characters, {1} decimals", [field.length, field.decimals])
        : t("number, {0} characters", [field.length]);
    case "D":
      return "YYYYMMDD";
    case "L":
      return "true / false";
    case "T":
      return "YYYY-MM-DD HH:MM:SS";
    case "I":
      return t("whole number");
    case "Y":
      return t("money, 4 decimals");
    case "B":
      return t("number");
    default:
      return field.type;
  }
}

interface FileChoice {
  token: string;
  name: string;
}

/** Edit records of a .dbf file in place; desktop app only. */
export default function DbfEditorPanel() {
  useLanguage();
  const [file, setFile] = useSessionState<FileChoice | null>("dbf.file", null);
  const [encoding, setEncoding] = useSessionState("dbf.encoding", "");
  const [table, setTable] = useState<DbfEditTable | null>(null);
  const [rows, setRows] = useState<DbfEditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [deleted, setDeleted] = useState<DbfDeletedFilter>("all");
  const [selected, setSelected] = useState<DbfEditRow | "new" | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");

  const body = useMemo(
    () => (file ? { file: file.token, ...(encoding ? { encoding } : {}) } : null),
    [file, encoding],
  );

  const load = useCallback(async () => {
    if (!body) return;
    setBusy(true);
    setError("");
    try {
      const opened = await apiRequest("POST /dbf/edit/open", { body });
      const page = await apiRequest("POST /dbf/edit/rows", {
        body: { ...body, offset, limit: PAGE, search, deleted },
      });
      setTable(opened);
      setRows(page.rows);
      setTotal(page.total);
    } catch (err) {
      setTable(null);
      setRows([]);
      setError(t(errorMessage(err)));
    } finally {
      setBusy(false);
    }
  }, [body, offset, search, deleted]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), search ? 250 : 0);
    return () => clearTimeout(timer);
  }, [load, search]);

  if (!dbfEditAvailable())
    return (
      <section className="grid min-w-0 gap-4" data-dbf-editor>
        <Intro />
        <p role="status" className="border bg-card p-4 text-sm">
          {t("DBF editing is available in the desktop app")}
        </p>
      </section>
    );

  const open = async () => {
    const choice = await desktopBridge()?.files?.openDbf?.();
    if (!choice) return;
    setFile(choice);
    setEncoding("");
    setOffset(0);
    setSelected(null);
    setSaved("");
  };

  const select = (row: DbfEditRow | "new") => {
    setSelected(row);
    setConflict(false);
    setError("");
    setSaved("");
    setDraft(
      row === "new"
        ? {}
        : Object.fromEntries(Object.entries(row.values).map(([k, v]) => [k, v ?? ""])),
    );
  };

  const replaceRow = (row: DbfEditRow) => {
    setRows((current) => {
      const at = current.findIndex((r) => r.recno === row.recno);
      if (at === -1) return [...current, row];
      const next = [...current];
      next[at] = row;
      return next;
    });
    setSelected(row);
    setDraft(Object.fromEntries(Object.entries(row.values).map(([k, v]) => [k, v ?? ""])));
  };

  const run = async (work: () => Promise<DbfEditRow>, done: string) => {
    setBusy(true);
    setError("");
    setConflict(false);
    setSaved("");
    try {
      replaceRow(await work());
      setSaved(done);
    } catch (err) {
      const message = errorMessage(err);
      setConflict(err instanceof ApiError && err.status === 409 && message === DBF_CONFLICT);
      setError(t(message));
    } finally {
      setBusy(false);
    }
  };

  const changed = (row: DbfEditRow) =>
    Object.fromEntries(
      Object.entries(draft).filter(([name, value]) => (row.values[name] ?? "") !== value),
    );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!body || !selected) return;
    if (selected === "new") {
      const values = Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== ""));
      void run(async () => {
        const row = await apiRequest("POST /dbf/edit/append", { body: { ...body, values } });
        setTotal((n) => n + 1);
        return row;
      }, t("Record added"));
      return;
    }
    const values = changed(selected);
    if (Object.keys(values).length === 0) return;
    void run(
      () =>
        apiRequest("POST /dbf/edit/update", {
          body: { ...body, recno: selected.recno, version: selected.version, values },
        }),
      t("Saved to the file"),
    );
  };

  const toggleDeleted = () => {
    if (!body || !selected || selected === "new") return;
    void run(
      () =>
        apiRequest("POST /dbf/edit/delete", {
          body: { ...body, recno: selected.recno, version: selected.version, deleted: !selected.deleted },
        }),
      selected.deleted ? t("Record restored") : t("Record marked deleted"),
    );
  };

  const reload = async () => {
    const recno = selected && selected !== "new" ? selected.recno : null;
    await load();
    setConflict(false);
    setError("");
    if (recno !== null && body) {
      const page = await apiRequest("POST /dbf/edit/rows", {
        body: { ...body, offset: recno - 1, limit: 1, search: "", deleted: "all" },
      });
      const row = page.rows.find((r) => r.recno === recno);
      if (row) select(row);
    }
  };

  const fields = table?.fields ?? [];
  const last = Math.min(offset + rows.length, total);

  return (
    <section className="grid min-w-0 gap-4" data-dbf-editor>
      <Intro />
      <p className="border-l-2 border-primary pl-3 text-sm">
        {t("Changes are written straight into the file. A backup is made before the first change.")}{" "}
        {t("Close this record in the program that owns the table first: if that program has it open, its save will overwrite your change.")}
      </p>
      {table?.notice && (
        <p role="note" className="border-l-2 border-destructive pl-3 text-sm">
          {reasonText(table.notice)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => void open()}>
          <FolderOpen />
          {t("Open DBF…")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => void desktopBridge()?.files?.showDbfBackups?.()}>
          <Archive />
          {t("Show backups")}
        </Button>
        {file && <strong className="truncate text-sm" data-dbf-file>{file.name}</strong>}
        {table && (
          <label className="flex items-center gap-2 text-sm">
            {t("Code page")}
            <select
              className="h-8 border bg-background px-2"
              value={encoding || table.encoding}
              disabled={busy}
              onChange={(e) => {
                setEncoding(e.target.value);
                setSelected(null);
              }}
            >
              {[...new Set([table.encoding, ...ENCODINGS])].map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {table && (
        <p className="text-xs text-muted-foreground">
          {t("Choose the code page the program that owns this table uses: text is read and written in it.")}
          {table.indexFiles.length > 0 && " " + t("Index files: {0}. Indexed fields are read-only.", [table.indexFiles.join(", ")])}
        </p>
      )}
      {error && !selected && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {table && (
        <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <div className="grid min-w-0 content-start gap-3 border bg-card p-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                className="h-9 min-w-48 flex-1 border bg-background px-2 text-sm"
                type="search"
                placeholder={t("Search records")}
                aria-label={t("Search records")}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setOffset(0);
                }}
              />
              <select
                className="h-9 border bg-background px-2 text-sm"
                aria-label={t("Records")}
                value={deleted}
                onChange={(e) => {
                  setDeleted(e.target.value as DbfDeletedFilter);
                  setOffset(0);
                }}
              >
                <option value="all">{t("All records")}</option>
                <option value="live">{t("Without deleted")}</option>
                <option value="deleted">{t("Only deleted")}</option>
              </select>
              <Button
                type="button"
                size="sm"
                disabled={!table.canAppend || busy}
                title={table.appendReason ? reasonText(table.appendReason) : undefined}
                onClick={() => select("new")}
              >
                <Plus />
                {t("Add record")}
              </Button>
            </div>
            {!table.canAppend && table.appendReason && (
              <p className="text-xs text-muted-foreground">{reasonText(table.appendReason)}</p>
            )}
            <div className="max-h-[60vh] overflow-auto">
              <table className="w-full border-collapse text-sm">
                <thead className="sticky top-0 bg-card">
                  <tr>
                    <th className="px-2 py-1 text-left">#</th>
                    {fields.map((f) => (
                      <th key={f.name} className="px-2 py-1 text-left font-mono text-xs">
                        {f.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr
                      key={row.recno}
                      data-dbf-row={row.recno}
                      data-deleted={row.deleted || undefined}
                      aria-selected={selected !== "new" && selected?.recno === row.recno}
                      className={`cursor-pointer border-t hover:bg-muted aria-selected:bg-muted ${row.deleted ? "text-muted-foreground line-through" : ""}`}
                      onClick={() => select(row)}
                    >
                      <td className="px-2 py-1 tabular-nums">
                        {row.recno}
                        {row.deleted && <span title={t("Deleted")}> *</span>}
                      </td>
                      {fields.map((f) => (
                        <td key={f.name} className="max-w-64 truncate px-2 py-1">
                          {row.values[f.name] ?? <em className="text-muted-foreground">NULL</em>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length === 0 && !busy && <p className="p-3 text-sm text-muted-foreground">{t("No records")}</p>}
            </div>
            <div className="flex items-center justify-between gap-2 text-sm">
              <span data-dbf-range>{total ? t("{0}–{1} of {2}", [offset + 1, last, total]) : ""}</span>
              <span className="flex gap-1">
                <Button type="button" variant="outline" size="sm" aria-label={t("Previous")} disabled={offset === 0 || busy} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                  <ChevronLeft />
                </Button>
                <Button type="button" variant="outline" size="sm" aria-label={t("Next")} disabled={last >= total || busy} onClick={() => setOffset(offset + PAGE)}>
                  <ChevronRight />
                </Button>
              </span>
            </div>
          </div>
          {selected && (
            <form className="grid content-start gap-3 border bg-card p-3" onSubmit={submit} data-dbf-form>
              <h3 className="flex items-center justify-between font-semibold">
                {selected === "new" ? t("New record") : t("Record {0}", [selected.recno])}
                {selected !== "new" && selected.deleted && <span className="text-xs text-destructive">{t("Deleted")}</span>}
              </h3>
              {fields.map((f) => (
                <label key={f.name} className="grid gap-1 text-sm" data-dbf-field={f.name}>
                  <span className="flex justify-between gap-2">
                    <span className="font-mono text-xs">{f.name}</span>
                    <small className="text-muted-foreground">{hint(f)}</small>
                  </span>
                  <input
                    className="h-9 border bg-background px-2 disabled:opacity-60"
                    value={draft[f.name] ?? ""}
                    disabled={!f.editable || busy}
                    onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })}
                  />
                  {f.reason && <small className="text-muted-foreground">{reasonText(f.reason)}</small>}
                </label>
              ))}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {saved && <p role="status" className="text-sm">{saved}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" disabled={busy}>
                  <Save />
                  {selected === "new" ? t("Add record") : t("Save")}
                </Button>
                {selected !== "new" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || !table?.canDelete}
                    title={table?.deleteReason ? reasonText(table.deleteReason) : undefined}
                    onClick={toggleDeleted}
                  >
                    {selected.deleted ? <Undo2 /> : <Trash2 />}
                    {selected.deleted ? t("Restore") : t("Mark deleted")}
                  </Button>
                )}
                {selected !== "new" && table && !table.canDelete && table.deleteReason && (
                  <p className="basis-full text-xs text-muted-foreground">{reasonText(table.deleteReason)}</p>
                )}
                {conflict && (
                  <Button type="button" variant="outline" size="sm" onClick={() => void reload()}>
                    <RefreshCw />
                    {t("Reload record")}
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(null)}>
                  {t("Cancel")}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  );
}

function Intro() {
  return (
    <header className="workspace-intro">
      <div>
        <h2 className="flex items-center gap-2">
          <TableProperties />
          {t("DBF editor")}
        </h2>
        <p className="workspace-description">{t("Fix values, add and delete records right in a .dbf file.")}</p>
      </div>
    </header>
  );
}
