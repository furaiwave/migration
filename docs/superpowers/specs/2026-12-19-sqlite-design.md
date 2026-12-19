# SQLite as a full database — design

**Intent.** The app is meant to be universal. First step beyond the five server engines: SQLite files as a first-class database — open, browse, query, migrate to and from any engine. User: "давай только для SQLite", then "делай" on the proposal below.

**Goals.** In the desktop app: pick a SQLite file (or create a new one) wherever a database connection is chosen; SQL editor (connect, schema tree, queries, cell edits by primary key, EXPLAIN QUERY PLAN, read-only mode, danger confirmations); migration with SQLite as source to any engine and as target from any engine, including DBF file import.
**Non-goals.** Other new engines (separate projects). Discovery of SQLite files. Query parameters `:id` (parked by the user). Version-upgrade mode for SQLite (no server versions).
**Anti-goals.** The web/server deployment reading arbitrary server paths; precision loss when migrating decimals or 64-bit integers; breaking the existing offline SQLite-dump mode in the editor.

**Constraints.** SQLite drivers already present: `rusqlite` (bundled) in the Rust connector, built-in `node:sqlite` in the gateway (Node 24 dev, Electron 45). The page never sees or sends file paths it invented: only the Electron main process turns a user's file-dialog choice into an opaque token. Web deployment (no desktop bridge) does not offer SQLite and its gateway refuses SQLite requests.

**Approaches.**
1. *Path-based via local services, desktop only (picked).* File dialog in Electron → token → gateway resolves the token to a path → Rust connector (editor) and `node:sqlite` (migration) open the file in place. Honest semantics: edits change the real file.
2. *Desktop + web with upload/download copies.* Adds server-side temp files, upload limits and a download step; about a third more work. Not wanted now.
3. *Browser-side sql.js for everything.* Migration runs in the gateway anyway, memory limits on big files, writes need an export step. Rejected.

**Design (as approved).**
- Connection forms show "SQLite" only in the desktop app; instead of host/port/user: a "Choose file" button (and for migration targets also "New file"), showing the file name.
- Editor: connection test reports `sqlite_version()`, single database `main`; schema tree lists tables, views, columns (type, nullability, PK) and indexes; read-only uses `PRAGMA query_only`; EXPLAIN uses the existing SQLite plan parser.
- Migration source: column kinds from declared type affinity; columns with no declared type are sampled. Target: `TEXT` for decimals (exact), `INTEGER`, `REAL`, `BLOB`, ISO text for dates; primary keys kept; batched inserts in one transaction.
- Web version: SQLite hidden; gateway answers "SQLite files are available in the desktop app".

**Left to the builder.** Token format and grant persistence, batch sizes, sampling size, exact affinity table, UI copy (translated into all 8 languages).
