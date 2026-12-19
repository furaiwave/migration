# DBF Editing In Place Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the desktop app, open a `.dbf` from disk and edit, add, delete and restore records in the original file without breaking the legacy program that uses it.

**Architecture:** The desktop main process hands the page an opaque token per chosen file (like SQLite). The gateway resolves it, reads with the existing pure-TS reader, and writes single records in place with positional `fs` writes, guarded by a per-record content hash, an index guard and a backup before the first change. A new client page edits records through a form.

**Tech Stack:** NestJS gateway (jest), Electron 45 (node --test), React 19 + Tailwind client, headless Edge smokes.

**Spec:** `docs/superpowers/specs/2026-12-19-dbf-editing-design.md`

## Global Constraints

- Token regex: `^dbf-[0-9a-f]{32}$`. The page never receives a path.
- Web refusal text, exact: `DBF editing is available in the desktop app`.
- Conflict text, exact: `The record was changed by another program. Reload it.` (HTTP 409).
- Locked/read-only texts: `The table is open exclusively in another program`, `The table is read-only`.
- Values travel as strings in the same form the reader shows them: C/N/F/I/Y/B plain text, D `YYYYMMDD`, L `true`/`false`/`''`, T `YYYY-MM-DD HH:MM:SS`.
- Editable types: C N F D L I Y T B. Everything else read-only. Single-byte code pages only for C.
- No commits; stay on `main` (the user commits). All new strings in the 10 client languages.

## Review Focus

1. Unchanged fields must stay byte-identical (no re-encoding of what the user did not touch) — test in Task 2 (round trip leaves other bytes untouched).
2. A record changed on disk between read and save is refused, never overwritten — test in Task 3.
3. Text that does not fit the field in bytes (Cyrillic in UTF-8 tables, long text) is refused, not truncated — test in Task 2.
4. A table with an index: indexed fields read-only, append refused, delete allowed — test in Task 2/3.
5. Backup exists before the first write and a failed backup blocks the write — test in Task 3.

---

### Task 1: File tokens (desktop + gateway)

**Files:**
- Create: `desktop/dbf-files.cjs`, `desktop/scripts/test-dbf-files.cjs`, `migration-gateway/src/dbf-files.ts`, `migration-gateway/src/dbf-files.spec.ts`
- Modify: `desktop/main.cjs`, `desktop/preload.cjs`, `migration-gateway/src/app-host.ts`, `migration-gateway/src/server.ts`

**Interfaces:**
- Produces: `setDbfFiles(resolver: DbfFiles | null, backupRoot?: string)`, `dbfFile(token: unknown): { path: string }` (throws BadRequest: web text / `Invalid DBF file` / `The DBF file is missing: <name>`), `dbfBackupRoot(): string`; `startApp({ dbfFiles, dbfBackupRoot })`; preload `files.openDbf(): Promise<{token,name}|null>`, `files.showDbfBackups(): Promise<void>`.

- [ ] Tests: gateway spec — no resolver → web text; bad token → `Invalid DBF file`; missing file → name only, no folder. Desktop test — grants persist, regex + `Object.hasOwn`, untrusted sender refused, same path returns same token.
- [ ] Watch them fail, implement (mirror `sqlite-files.*`), watch pass.

### Task 2: `dbf-edit.ts` — table description and value encoding (pure)

**Files:** Create `migration-gateway/src/dbf/dbf-edit.ts`, `migration-gateway/src/dbf/dbf-edit.spec.ts`

**Interfaces:**
- Produces:
  - `describeTable(path: string): EditableTable` — `{ name, encoding, recordCount, fields: EditableField[], indexFiles: string[], memoFile: string|null, canAppend: boolean, appendReason: string|null }`; `EditableField = { name, type, length, decimals, editable, reason: string|null }` (reason one of `Memo and binary fields are read-only`, `Used by index <TAG>`, `The code page of this table cannot be written`, `This index file cannot be read; fields are read-only`).
  - `encoderFor(encoding: string): ((text: string) => Buffer) | null` (null for multi-byte).
  - `encodeValue(field: DbfFieldDescriptor, value: string, typeByte: number, encode): Buffer` — throws `EditError(message)` (400) on invalid input.
- [ ] Tests (temp files built with a fixture builder like `dbf-browse.spec.ts`):
  - C: `'Ок'` in cp866 table → bytes `8E AA` + spaces; longer than field → `Too long for NAME: 41 of 40 bytes`; char outside code page → `NAME: "€" cannot be stored in cp866`.
  - N(10,2): `'1.5'` → `'      1.50'`; `'1.555'` → `Too many decimals for AMOUNT (2 allowed)`; `'abc'` → `AMOUNT is not a number`; overflow `'123456789.00'` → `AMOUNT does not fit 10 characters`.
  - D: `'20240229'` ok, `'20230229'` → `BORN is not a valid date (YYYYMMDD)`, `''` → 8 spaces.
  - L: `true`→`T`, `false`→`F`, `''`→`?` (VFP) / space (dBASE III).
  - I: `'-5'` → int32 LE; `'2147483648'` → out of range. Y: `'12.3456'` → int64 123456; `'1.23456'` → too many decimals. T: `'2024-01-02 03:04:05'` round trips through `julianDateTime`. B: `'0.1'` → double LE.
  - Round trip: for a mixed fixture, `encodeValue(field, previewValue(...))` reproduces the original bytes for every editable field.
  - Index guard: CDX with tag expression `UPPER(NAME)+STR(ID)` → NAME, ID read-only with `Used by index <TAG>`, others editable, `canAppend=false`; sibling `.NDX` → all fields read-only, `canAppend=false`.
- [ ] Watch fail, implement, watch pass.

### Task 3: `dbf-edit.ts` — writes

**Interfaces:**
- Produces: `readRows(path, query: BrowseQuery & { deleted: 'live'|'deleted'|'all' }, signal)` → `{ total, rows: { recno, deleted, version, values }[] }`; `updateRecord(path, recno, version, values: Record<string,string>)`, `appendRecord(path, values)`, `setDeleted(path, recno, version, deleted: boolean)` → the new row; `versionOf(record: Buffer): string` (sha1 hex). Backups via `ensureBackup(path)` once per path per process into `dbfBackupRoot()/<yyyymmdd-hhmmss>-<name>/`.
- [ ] Tests: update writes only the record (all other file bytes identical), header date updated; stale version → 409 conflict text, file unchanged; append → count+1, record at end, trailing 0x1A, blank fields encoded as blanks; delete/restore flips byte 0 only; indexed field in values → 400; read-only file → `The table is read-only`; backup copies DBF+FPT+CDX before first write and only once; backup failure → write refused, file unchanged.
- [ ] Watch fail, implement, watch pass.

### Task 4: Controller

**Files:** Create `migration-gateway/src/dbf/dbf-edit.controller.ts` (+ spec); Modify `dbf.module.ts`.
- Routes: `POST /dbf/edit/open {file}`, `POST /dbf/edit/rows {file, offset, limit, search, column, deleted}`, `POST /dbf/edit/update {file, recno, version, values}`, `POST /dbf/edit/append {file, values}`, `POST /dbf/edit/delete {file, recno, version, deleted}`. DTOs with class-validator (`file` matches token regex; `values` object of strings, ≤255 keys).
- [ ] Tests: web refusal through the controller; unknown field → 400; full update round trip over HTTP-less controller calls.

### Task 5: Client page

**Files:** Create `client/src/components/DbfEditorPanel.tsx`, `client/src/api/dbf-edit.types.ts`, `client/scripts/smoke-dbf-editor.cjs`; Modify `client/src/client/client.ts`, `client/src/lib/desktopBridge.ts` (`openDbf`, `showDbfBackups`, `dbfEditAvailable()`), `client/src/lib/workspaceNavigation.ts` (+`"dbf"` page), `client/src/hooks/useWorkspaceNavigation.ts`, `client/src/App.tsx`, `client/src/components/WorkspaceHome.tsx`, `client/src/components/WorkspaceNavigation.tsx`, `client/src/i18n/messages.json`.
- Page `?view=dbf`, title "DBF editor"; hidden from navigation and home without the bridge; with no bridge the page says the web text.
- [ ] Browser smoke (fake bridge, mocked API): open → grid; click row → form with read-only reasons; save sends `{file, recno, version, values}` with only changed fields; 409 shows conflict text and "Reload record"; add/delete buttons; no entry without bridge.

### Task 6: End to end + suites

- [ ] `desktop/scripts/smoke-dbf.cjs`: built app, fixture DBF (cp866, C/N/D/L), fake bridge token; edit a value through the UI, add a record, delete one; assert file bytes with the existing reader and that a backup folder exists.
- [ ] Full suites (gateway jest, client unit + smokes, desktop test, cargo test untouched), lint, `npm run dist`.
