# SQL editor

Open **SQL editor** from the navigation bar to work with PostgreSQL, MySQL/MariaDB or Microsoft SQL Server. SQL runs through the Rust connector; the TypeScript interface provides CodeMirror editing, a schema explorer, query tabs and virtualized results.

## Layout

The explorer with the schema tree and the run history is on the left. On the right are the query tabs, the toolbar, the editor and the results below it. Drag the borders, or focus them and use the arrow keys, to resize the explorer and the editor. The connection status in the page header opens the connection dialog. On narrow screens the panes stack vertically.

## Workflow

1. Click **Not connected** in the header, enter the connection settings, optionally load the database list, and click **Connect**. Saved connections are listed in the dialog, and when nothing is connected also in the explorer. Changing fields in the dialog does not drop the current connection until you connect again. Profiles contain endpoint, database, user and TLS settings; passwords remain in memory.
2. Write SQL, open a UTF-8 .sql file, or select a table in the tree and click **Browse rows** to run a bounded SELECT in a new tab. Double-click a tab to rename it; middle-click closes it.
3. **Ctrl+Enter** (**Run**) executes the selected text, or the statement at the cursor when nothing is selected; the editor shades that statement. **Ctrl+Shift+Enter** (**Run script**) executes the whole tab. Statement boundaries respect strings, comments, quoted identifiers and PostgreSQL dollar quoting. When the database reports an error position, the editor underlines it.
4. Each result set opens in its own tab below the editor. **Messages** lists row counts, errors and timings of the runs in the tab. In the grid you can select cells with the mouse or keyboard, copy them as tab-separated text with Ctrl+C, sort and resize columns (double-click a column border to fit it), filter the retained rows, open a cell's full retained value with a double-click or Enter, or export CSV/JSON. Values are strings or null, preserving large integers and decimal precision. JSON exports use separate columns and rows arrays, retaining duplicate column names.
5. **Stop** aborts the HTTP request and terminates its native worker. It does not undo already committed SQL; inspect the database before repeating writes.

INSERT, UPDATE, DELETE and DDL execute with the connected user's permissions. DDL changes appear in the tree after **Refresh structure**.

Each run opens a dedicated connection. Submit BEGIN/COMMIT and related statements as one script; transactions, connection-local settings and temporary tables do not carry across executions. Closing a connection rolls back an uncommitted transaction. Query tabs, imported SQL text, history, row limits, pane sizes and connection metadata are restored after F5 through the active workspace cache. Passwords and query result sets are kept in memory. Reload requires an explicit connection and never reruns SQL; use **Save SQL file** for a portable script.

## Safety and read-only connections

Before a run on a database, the editor checks each statement. `DROP` (including `ALTER … DROP`), `TRUNCATE`, and `UPDATE` or `DELETE` without a top-level `WHERE` need confirmation; the prompt lists them with their position in the script. Cancelling sends nothing. Comments, strings and subqueries do not count, so a `WHERE` inside a subquery does not bound an `UPDATE`. SQL dumps run in a temporary copy and are not checked.

**Read/write** in the header switches the connection to **Read only**, and saved connections remember the setting. In read-only mode the editor refuses statements that change data, structure, permissions or server state before sending them, and **Edit data** is off. On PostgreSQL and MySQL/MariaDB every run also starts with `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` or `SET SESSION TRANSACTION READ ONLY`, so the server refuses writes that the check might miss, such as a function that modifies data. Its result is hidden. SQL Server has no session read-only mode; there only the editor's check applies. Read-only mode prevents accidents; it does not replace database permissions, so give production connections a user without write rights.

## Schema tree menu

Right-click a table, view or column in the tree, or press **Shift+F10** or the menu key, to open its menu:

- **Browse rows** and **Count rows** run in a new tab.
- **Show DDL** opens the definition in a new tab. MySQL uses `SHOW CREATE TABLE` / `SHOW CREATE VIEW`; SQLite dumps use the SQL stored in `sqlite_master`; PostgreSQL and SQL Server views use `pg_get_viewdef` and `OBJECT_DEFINITION`. PostgreSQL and SQL Server tables get a `CREATE TABLE` written from the column list, with columns, types, NOT NULL and the primary key; a comment says that defaults, indexes, foreign keys and checks are not included.
- **Generate SELECT**, **Generate INSERT** and **Generate UPDATE** open SQL in a new tab without running it. INSERT has a NULL with the column type for every column; UPDATE compares the key with NULL, so it matches no row until you fill in values.
- **Insert name** and **Copy name** use the quoted, schema-qualified name. For a column there are also **Most frequent values**.

## Editing table data

Results of a plain `SELECT` from one table, such as **Browse rows**, can be edited: click **Edit data**. The editor looks up the table's primary key, which must be part of the result. Double-click a cell, press Enter or F2, or start typing to change it; Delete sets NULL. Changed cells are highlighted until you **Discard** them or click **Review and apply**. The review shows the generated script: one UPDATE per changed row, matched by the original key values, inside a single transaction. **Open in new tab** lets you adjust the script before running it. After the changes are applied, the grid shows the new values. If a statement does not change exactly one row, Messages shows a warning. Results with joins, grouping, DISTINCT, subqueries or several tables cannot be edited.

## Execution plans

**Explain** shows the estimated plan of the statement at the cursor (or the selection) without running it: PostgreSQL `EXPLAIN (FORMAT JSON)`, MySQL `EXPLAIN FORMAT=JSON`, SQLite `EXPLAIN QUERY PLAN` for SQLite dumps. **Explain analyze** (PostgreSQL) runs the statement with `ANALYZE, BUFFERS` and adds the actual rows and time of each step. SQL Server returns its plan through `SET STATISTICS XML`, which runs the statement. Before a plan would run a statement that changes data, the editor asks for confirmation. The **Plan** tab shows the steps as a tree with their estimated rows, cost and share of the total; **Raw** shows the server's original output.

## Suggestions, snippets and formatting

Suggestions open while you type; **Ctrl+Space** opens them on demand, and **Enter** or **Tab** accepts the highlighted one. They include keywords, schemas, tables and views with their column count, columns with their type, primary key and NOT NULL flags, and the common functions of the connected dialect with their arguments.

Snippets are listed with a preview of the SQL they insert. After a snippet is inserted, **Tab** moves to the next field and fields with the same name change together. Snippet bodies follow the dialect, for example `LIMIT` or `TOP`, `ON CONFLICT`, `ON DUPLICATE KEY UPDATE` or `MERGE`.

| Type | Inserts |
| --- | --- |
| `sel`, `selt`, `cnt`, `dist` | SELECT with WHERE, with a row limit, count, DISTINCT |
| `grp`, `dup` | GROUP BY with HAVING; values that occur more than once |
| `join`, `ljoin`, `exists` | JOIN, LEFT JOIN, WHERE EXISTS |
| `case`, `rown` | CASE expression, ROW_NUMBER() window |
| `cte`, `rcte` | WITH query, recursive WITH query |
| `ins`, `inss`, `ups`, `upd`, `del` | INSERT VALUES, INSERT SELECT, insert or update, UPDATE, DELETE |
| `tx`, `crt`, `addc`, `idx`, `cols` | transaction, CREATE TABLE, ADD COLUMN, CREATE INDEX, the columns of a table |

Inside a function call, a hint above the cursor shows the function's arguments with the current one highlighted. Hover over a table name to see its columns and types, or over a function to see its arguments.

**Format** (**Shift+Alt+F**) formats the selection, or the whole tab, in the connected database's SQL dialect with uppercase keywords. **Ctrl+Alt+E** runs **Explain**.

## Schema tree

Use **Database** in the explorer to see schemas, tables, views and columns from the current connection. Expand a schema and select a table to open a SELECT draft or browse a bounded set of rows. Select a column to insert its quoted name. You can search for schemas, tables, column names and types, or navigate the tree with the arrow keys.

## Run SQL on a dump

Choose **SQL dump** in the explorer and open a plain-text UTF-8 dump with table definitions and data, up to 50 MB. **Open in SQL editor** on the SQL dump page uses the file already loaded there. The schema tree and SQL completion are available as soon as the app reads the schema.

Click **Browse rows** on a table or use **Run**, **Run script**, **Ctrl+Enter** or **Ctrl+Shift+Enter** in the editor. The first run imports the file into a temporary database in a background worker. The file and results stay in the application. Subsequent queries share the temporary database, including changes from SQL executed in that session. **Stop**, clearing or replacing the dump, and reloading the app discard the temporary session. Running again after **Stop** restores the original data from the file.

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

The native protocol test uses a local PostgreSQL protocol fixture and the actual Rust driver, not a production database. Browser tests mock API responses to verify editing, statement-at-cursor and script runs, table-data editing, plans, formatting, selection, tabs, completion, virtualization, exports, localization, cancellation and credential privacy. Real server authentication, SQL semantics and vendor-specific behavior still require testing against the intended database.
