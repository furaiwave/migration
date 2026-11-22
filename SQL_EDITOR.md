# SQL editor

Open **SQL editor** from the navigation bar to work with PostgreSQL, MySQL/MariaDB or Microsoft SQL Server. SQL runs through the Rust connector; the TypeScript interface provides CodeMirror editing, a schema explorer, query tabs and virtualized results.

## Workflow

1. Enter connection settings, optionally load the database list, and click **Connect**. Expand **Connection** to change settings or save a profile. Profiles contain endpoint, database, user and TLS settings; passwords remain in memory.
2. Write SQL, open a UTF-8 .sql file, or select a table in the tree and click **Browse rows** to run a bounded SELECT in a new tab.
3. **Ctrl+Enter** executes selected text, or the entire script when nothing is selected. SQL completion includes accessible schemas, tables and columns. Use the editor's standard find, undo and redo shortcuts.
4. Inspect result sets, sort columns, filter the retained rows, double-click a cell for its full retained value, or export CSV/JSON. Values are strings or null, preserving large integers and decimal precision. JSON exports use separate columns and rows arrays, retaining duplicate column names.
5. **Stop** aborts the HTTP request and terminates its native worker. It does not undo already committed SQL; inspect the database before repeating writes.

INSERT, UPDATE, DELETE and DDL execute with the connected user's permissions. The result grid is read-only; modify data by submitting SQL. DDL changes appear in the tree after **Refresh structure**.

Each run opens a dedicated connection. Submit BEGIN/COMMIT and related statements as one script; transactions, connection-local settings and temporary tables do not carry across executions. Closing a connection rolls back an uncommitted transaction. Query tabs, imported SQL text, history, row limits and connection metadata are restored after F5 through the active workspace cache. Passwords and query result sets are kept in memory. Reload requires an explicit connection and never reruns SQL; use **Save SQL file** for a portable script.

## Schema tree

Use **Database** in the explorer to see schemas, tables, views and columns from the current connection. Expand a schema and select a table to open a SELECT draft or browse a bounded set of rows. Select a column to insert its quoted name. You can search for schemas, tables, column names and types, or navigate the tree with the arrow keys.

## Run SQL on a dump

Choose **SQL dump** in the explorer and open a plain-text UTF-8 dump with table definitions and data, up to 50 MB. **Open in SQL editor** on the SQL dump page uses the file already loaded there. The schema tree and SQL completion are available as soon as the app reads the schema.

Click **Browse rows** on a table or use **Run SQL** or **Ctrl+Enter** in the editor. The first run imports the file into a temporary database in a background worker. The file and results stay in the application. Subsequent queries share the temporary database, including changes from SQL executed in that session. **Stop**, clearing or replacing the dump, and reloading the app discard the temporary session. Running again after **Stop** restores the original data from the file.

- PostgreSQL plain dumps can use `COPY FROM stdin` or `INSERT`. Export a single database with `pg_dump --format=plain --no-owner --no-privileges`. The local engine uses its own roles and built-in extensions.
- SQLite `.dump` scripts run with SQLite syntax.
- MySQL and MariaDB table exports use `CREATE TABLE` and literal `INSERT INTO ... VALUES` with values for every column. Export binary columns with `--hex-blob`. The app imports table data into PostgreSQL, so local queries use PostgreSQL syntax. Temporal values and JSON are imported as text to preserve their stored representation. Export tables and data when the source contains procedures, triggers, views or generated columns.

Choose **Database** to run queries against a connected database.

## Responsiveness and limits

- The editor loads lazily when opened. The grid virtualizes rows and columns instead of mounting every cell. Its browser test exercises 5000 × 16 cells while rendering around 300 cells.
- Rust reads driver responses incrementally. It retains up to the selected row limit (1–5000) per result set, at most 16 sets and 512 columns per set, within a shared 2,000,000-byte data budget. The result may therefore contain fewer rows than requested.
- Cell text is capped at 16,384 UTF-8 bytes, column labels at 256 bytes and type labels at 128 bytes. Clipped cells/columns and truncated results are marked; exports contain only the retained data.
- Execution is limited to 30 seconds. Remaining rows are drained to finish the submitted batch; a display limit does not make an unrestricted database query cheap. Use WHERE/LIMIT/TOP for database-side limits.
- A statement batch is at most 196,608 UTF-8 bytes, and its full native request at most 262,144 bytes. Interactive SQL files may be up to 2 MB. The separate SQL dump inspector supports larger files.
- SQL Server completion does not expose affected-row counts through the current streaming adapter; a command without a result set reports completion. PostgreSQL and MySQL report available command counts.
- Each native worker uses two runtime threads. The bridge admits up to four concurrent native operations and bounds query response transport to 4 MB.
- Driver error details, SQL text, passwords and result values are not written to the activity log. PostgreSQL SQLSTATE and error positions are returned alongside sanitized error categories.

## Checks

~~~powershell
npm.cmd --prefix client run test:editor
npm.cmd --prefix client run test:english
npm.cmd --prefix client run test:editor:browser
npm.cmd --prefix migration-gateway test -- --runInBand
npm.cmd --prefix migration-gateway run build
cargo test --offline --locked --manifest-path native/db-connector/Cargo.toml
cargo clippy --offline --locked --manifest-path native/db-connector/Cargo.toml --all-targets -- -D warnings
cargo build --offline --release --locked --manifest-path native/db-connector/Cargo.toml
node native/db-connector/scripts/test-query-protocol.cjs
~~~

The native protocol test uses a local PostgreSQL protocol fixture and the actual Rust driver, not a production database. Browser tests mock API responses to verify editing, selection, tabs, completion, virtualization, exports, localization, cancellation and credential privacy. Real server authentication, SQL semantics and vendor-specific behavior still require testing against the intended database.
