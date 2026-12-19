# DBF editing in place — design

Date: 2026-12-19. The user asked for "administration of DBF databases themselves: other systems still use them, so in case of need simply edit the contents", then handed every decision to me ("делай то что считаешь нужным"). Every choice below is my call.

## Intent

Legacy programs (FoxPro, Clipper, dBASE) still read and write these tables. Today Data Migrator only reads uploaded *copies*. The user needs to fix a wrong value, add a record or mark one deleted **in the original file**, so the legacy program sees the change, without breaking that program.

## Goals

- Desktop app: open a `.dbf` from disk, page/search through its records, edit a record, add a record, mark deleted / restore.
- Every write is safe for the legacy program: same byte layout, same code page, header kept consistent, nothing outside the changed record touched.
- Never lose another program's concurrent change silently.
- A backup of the table (and its memo/index files) before the first change in each opening.

## Non-goals (v1)

- Changing structure (add/drop/rename fields), PACK, ZAP, REINDEX.
- Editing memo (M), general (G), picture (P), varchar/varbinary (V/Q), blob (W) fields, or setting VFP NULLs. They are shown read-only.
- Updating index files. Fields used by an index are read-only instead (below).
- The web deployment: uploaded files are temporary copies; editing them would change nothing the legacy program sees. The web build answers "DBF editing is available in the desktop app".

## Anti-goals (failure even if it "works")

- A legacy program reports a corrupt table or a corrupt index after our edit.
- A value is silently truncated, rounded or turned into `?` by the code page.
- Two people edit the same record and one change disappears without an error.
- The page learns file paths.

## Approaches considered

1. **Edit the uploaded copy, then download it** — no path access needed, works on the web. Rejected: the user must replace the original file by hand while the legacy program may be running; easy to overwrite newer data.
2. **Desktop-only, token per file, in-place record writes (chosen)** — same pattern as SQLite files: the main process shows the open dialog and hands the page an opaque token `dbf-<32 hex>`; the gateway (running in the main process) resolves it to the path and writes single records with `fs` positional writes.
3. **Rewrite the whole file on save** — simplest code, but rewrites bytes the legacy program may be writing at that moment, and a crash mid-write corrupts the table. Rejected.

## Design

### Desktop
- `desktop/dbf-files.cjs`: grants like `sqlite-files.cjs` (persisted JSON in userData, token regex `^dbf-[0-9a-f]{32}$`), IPC `dbf:open` (dialog filter `dbf`), `dbf:backups` (opens the backups folder with `shell.openPath`). Same `trusted(event)` guard.
- Preload: `files.openDbf()`, `files.showDbfBackups()`.
- `startApp({ dbfFiles })` resolver; gateway `src/dbf-files.ts` with `dbfFile(token) → { path }`, refusing with "DBF editing is available in the desktop app" when no resolver.
- Backups go to `<userData>/dbf-backups/<yyyymmdd-hhmmss>-<name>/` (the DBF and its same-named .FPT/.DBT/.CDX/.MDX), not next to the table: legacy folders are often network shares scanned by the legacy program. `startApp({ dbfBackupRoot })`.

### Gateway: `src/dbf/dbf-edit.ts` (pure, tested)
- `openEditable(path)`: parses the header with the existing reader (`parseTable` over `diskBytes`), finds sibling memo/index files by base name (case-insensitive), reads CDX tags, and returns fields with `editable: boolean` and `reason` (`memo`, `type`, `index:<TAG>`, `encoding`, `system`).
- Index guard: a field is read-only when its name appears as an identifier in any tag expression or FOR filter of the structural CDX (or an `.MDX`/`.IDX`/`.NDX` sibling with the same base name — those we cannot parse, so with them *every* field is read-only and append is refused, with a reason). Delete/restore is allowed with indexes: FoxPro keeps deleted records in its indexes.
- Append is refused when the table has an index (it would be missing from it).
- Encoding: single-byte code pages only (encoder = reverse of the existing decoder over 0x00–0xFF). Multi-byte code pages make C fields read-only. A character the code page cannot hold is an error naming it.
- Value encoding per type: C (pad with spaces; byte length ≤ field length, else error), N/F (right-aligned ASCII, decimals rounded only if exactly representable — otherwise error "too many decimals"; width overflow error), D (`YYYY-MM-DD` input → `YYYYMMDD`, blank allowed), L (`T`/`F`/blank → `?` for VFP, space for dBASE), I (int32 LE, range checked), Y (int64 LE ×10000, max 4 decimals), T (VFP: julian day + ms, int32 LE each; input ISO `YYYY-MM-DDTHH:MM:SS`), B (double LE).
- Optimistic concurrency: each row the page receives carries `version` = SHA-1 of the record's raw bytes. Every write re-reads the record and refuses with 409 "The record was changed by another program. Reload it." when the hash differs. Append re-reads the header count and writes at the then-current end.
- Writes: open `r+`, positional write of the record (one `fs.writeSync`), update header last-update date (bytes 1–3) and, for append, record count (4–7) plus the trailing 0x1A; `fsyncSync`; close. A file opened read-only or locked by Windows sharing gives "The table is open exclusively in another program" / "The table is read-only".
- Backup: before the first write per (token, process run), copy the files; failure to back up refuses the write.

### Gateway: `src/dbf/dbf-edit.controller.ts`
- `POST /dbf/edit/open {file}` → table summary (name only, fields with editable/reason, code page, record count, flags: hasIndex, canAppend).
- `POST /dbf/edit/rows {file, offset, limit, search, column, sort, dir, deleted:'live'|'deleted'|'all'}` → rows `{recno, deleted, version, values}` (reuses `browseTable` search/sort where possible).
- `POST /dbf/edit/update {file, recno, version, values}`, `POST /dbf/edit/append {file, values}`, `POST /dbf/edit/delete {file, recno, version, deleted:boolean}` → the new row.
- DTOs whitelisted; values are strings or null-free maps keyed by field names; unknown or read-only field → 400.

### Client
- New workspace view "DBF editor" (sidebar entry, desktop only; hidden without the bridge, like SQLite).
- Toolbar: "Open DBF…", file name, record count, "Add record" (disabled with reason), "Show backups", search box, "Show deleted" toggle.
- Grid of records (recno, deleted mark, fields; paging 200). Clicking a row opens a record form on the right: one input per field with type-aware hints (length, decimals, date), read-only fields greyed with the reason; Save / Mark deleted / Restore / Cancel. Errors (validation, conflict, locked) show inline; conflict offers "Reload record".
- A one-line notice: "Changes are written straight into the file. A backup is made before the first change."
- All strings in the 10 languages.

## Testing
- Unit tests of encoding per type, index guard, encoder errors, concurrency conflict, append header/EOF, delete flag, backup, read-only files.
- A round trip: edit with our writer, read back with the existing reader, compare; and bytes outside the record untouched.
- Controller tests: web refusal, DTO whitelisting, read-only field refusal.
- Browser smoke with a fake bridge; desktop end-to-end smoke on the built app.

## Left to the builder
- Exact component split in the client, styling within the existing design system.
- Hash algorithm details, buffer handling.
