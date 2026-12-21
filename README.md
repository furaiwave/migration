<img src="desktop/assets/icon.png" width="72" alt="">

# Data Migrator

**Version 0.1.7**

Inspect legacy table files (dBASE, FoxPro, Visual FoxPro) and migrate them to MySQL, MongoDB, PostgreSQL, Microsoft SQL Server or Redis.

## Download

**[Latest Windows release →](https://github.com/furaiwave/migration/releases/latest)**

- `data-migrator-setup-<version>.exe` — installer with desktop and Start menu shortcuts.
- `data-migrator-<version>-portable.exe` — a single executable, with no installation required.

The files are unsigned, so Windows SmartScreen may display a warning on the first launch: choose **More info → Run anyway**.

The installed app checks GitHub Releases for a new version a few seconds after it starts and every six hours; the sidebar shows the version and **Check for updates**. Nothing is downloaded until you click **Download update**. The update installs when you click **Restart and install** or the next time you quit, keeping the folder chosen at setup. The portable executable cannot replace itself: the sidebar links to the releases page. Installations older than 0.1.7 do not have the updater and need one manual install. Releases must include `latest.yml` and the `.blockmap` next to the installer; the release workflow uploads them.

## Development

For the first launch, run these commands from the repository root. You need Node.js/npm, Rust/Cargo and a C++ linker; on Windows, install MSVC Build Tools.

~~~sh
npm install
npm run install:services
npm start
~~~

After setup, `npm start` is sufficient: it first builds `native/db-connector` in release mode, then starts Vite (`http://localhost:5173`) and NestJS (`http://127.0.0.1:3000`) together with automatic restarts after changes. The initial Rust build can take longer while dependencies compile.

The Rust connector runs as a gateway child process for each request, so it does not need a separate persistent server. Restart `npm start` to pick up Rust changes. `Ctrl+C` stops both servers; if either process exits, the other stops too. You can also run the Node services separately with `npm run start:client` and `npm run start:gateway`.

| Directory | Contents |
| --- | --- |
| `client` | React/Vite interface — `npm run dev` |
| `migration-gateway` | NestJS API — `npm run start:dev` |
| `desktop` | Electron application — `npm run build`, `npm start`; installer — `npm run dist` |

## CI/CD

**CI** (`.github/workflows/ci.yml`) runs on every push to `main`, on every pull request and by hand. On Linux it checks that every part has the same version, lints, builds and tests the API and the client (including the Rust connector the API tests call), builds the web image (which runs the Rust tests), validates the Compose and Caddy configuration, and smoke-tests the image read-only and against a real Redis. On Windows it runs the Rust tests (record locks), the desktop unit tests, builds the desktop app and runs its end-to-end tests and every client browser test in Edge.

**Releases** (`.github/workflows/release.yml`) run all of CI first and publish only when it passes:

~~~sh
node scripts/version.mjs 0.2.1        # one version in every package.json, lock file and Cargo.toml
git commit -am "Version 0.2.1"
git tag v0.2.1
git push origin main v0.2.1
~~~

The tag must match that version (`node scripts/version.mjs --check v0.2.1`), or nothing is published. The release then attaches the installer, the portable executable, `latest.yml` and the block map to a GitHub release (installed copies update from it), and pushes the web image to `ghcr.io/furaiwave/migration` tagged `0.2.1`, `0.2` and `latest` (see [DEPLOYMENT.md](DEPLOYMENT.md)). Running **Release** by hand from the Actions tab only checks and builds: the installer is attached to the run, and nothing is published.

## Interface language

English is the default, regardless of the browser language. The language selector retains native language names and supports Ukrainian, English, French, Spanish, Polish, Japanese, Korean, German, Swedish and Italian. Explicit selections are remembered between launches. Existing installations also start in English after this update; later selections remain persistent. Translations run locally without external services. source filenames, field names and data are never translated.

Source strings and translation keys are English. Other languages live in the translation catalog; context suffixes distinguish grammatical forms without appearing in the rendered English text.

Translation catalog: `client/src/i18n/messages.json`. Check it with `cd client` followed by `npm run test:i18n`.

## Themes

Choose a theme in the selector under the language selector:

| Theme | Look |
| --- | --- |
| Default (system) | Default light or Default dark, following the system setting |
| Default light / Default dark | Off-white paper with hot pink and acid lime / a strict night blue |
| Sunset | Plum dusk, amber and coral, a sun setting behind the workspace |
| Vaporwave | Indigo night, hot pink and cyan neon, a sun over a wireframe grid |
| Terminal | Green phosphor on black, amber warnings, monospaced type, faint scanlines |
| Arctic | Cool white and slate with glacier blue |
| Sepia | Warm paper and brown ink with sienna and ochre, set in IvyPresto Text |
| High contrast | Black and white with yellow actions, thick focus rings and underlined links |

Every theme keeps the hard-edged interface (square corners, outlined panels, unblurred offset shadows, controls that press in) and meets WCAG AA contrast for text and syntax colours, which `npm run test:theme` in `client` checks. Your choice persists between launches; **Default (system)** forgets it and follows the system again. Palettes live in `client/src/index.css`, one block per theme, and the list in `client/src/lib/theme.ts`.

## Migration size

A table-file upload supports up to 1 TB (1,000,000,000,000 bytes) of DBF, memo and CDX files per session. The gateway writes uploads to disk and scans the files in blocks. Keep sufficient space in the sessions directory. The normal 30-table limit and the individual source/destination format limits still apply. A single memo can be up to 64 MiB, subject to the destination value limit.

Import defaults preserve empty strings and keep records marked deleted in separate tables, collections or Redis keys. Incomplete table files, unreadable values and unavailable memo values stop the import. For large file sets, the plan omits automatic key inference to keep memory bounded and reports that choice. Review the conversion plan and destination schema before starting.

Between-database transfers use the same 1 TB limit per job and stream source rows. See [MIGRATIONS.md](MIGRATIONS.md) for how the gateway counts data, verifies writes and handles interrupted jobs.

## MySQL synchronization

Live MySQL Sync checks existing unique indexes before writing. Every unique index must include the complete planned primary key; prefix and expression indexes do not establish that identity. An unrelated unique index could otherwise direct an upsert to a row with a different primary key, as described in the [MySQL upsert documentation](https://dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html). Review a rejected schema or choose another import mode explicitly.

Append and Sync also compare existing column types, character sets and key collations with the plan before changing tables. Compatible wider integer, decimal, text and binary columns are accepted. Narrower types, implicit conversion of text identifiers to numbers, non-utf8mb4 character columns and different key comparison rules are rejected. Adjust the plan or destination schema to resolve a mismatch; validation does not alter an existing schema automatically.

Generated MySQL scripts enable `STRICT_ALL_TABLES` for their session and restore the previous SQL mode on completion. Metadata and warnings remain line comments in SQL and mongosh exports, including when an uploaded field name contains CR, LF or Unicode line separators.

FoxPro and dBASE 7 timestamps retain milliseconds; MySQL uses `DATETIME(3)` by default. A narrower temporal override is rejected when it would discard nonzero fractional seconds. Valid dates before year 1000 remain available to other engines, while the MySQL plan reports its destination range restriction. Binary fields preserve zero bytes, empty byte sequences and explicit NULL as distinct values across all five destinations.

## PostgreSQL and Microsoft SQL Server

Select PostgreSQL or MSSQL in **Export to**. Enter the host, port (5432 / 1433), user, password and an **existing** database, then test the connection and review the plan. The import uses the public / dbo schemas and password authentication. TLS is enabled; you can explicitly trust a self-signed server certificate for a local server.

Supported modes are append rows and replace tables. The entire import runs in one transaction; an error or cancellation before commit rolls back the changes. If the connection is lost while confirming commit, the job reports an uncertain outcome: check the database before retrying. Dependencies outside the selected tables are not removed with CASCADE. Supported values include text, exact decimals, dates, booleans, binary data and memo fields. Deleted records can be written into separate tables, and verified foreign keys can be created. MSSQL decimal precision overflow and zero bytes in PostgreSQL text are rejected before tables are changed.

Sync and SQL dump export are not yet supported for these two engines. CDX candidate keys are migrated; secondary indexes based on FoxPro expressions are not, and the plan reports this. Progress and results appear in the console. The last 2000 log entries are stored locally and can be downloaded with the .log button.

Drivers: [node-postgres](https://node-postgres.com/features/queries) and [node-mssql](https://github.com/tediousjs/node-mssql). Values use bound parameters, and passwords are not logged.

## Rust database discovery and connection checks

The **Server for a future import** panel is available before source upload. Click **Find database servers**, select a discovered server and choose **Use for import**. The database engine, address and port are copied into the import form; the selection is saved without a password. Changes to an open import form's address are deferred until the current import finishes.

The Rust module at native/db-connector searches Windows services, the SQL Server registry, processes and local ports, and performs connection checks initiated from the interface. MySQL/MariaDB, MongoDB, PostgreSQL, MSSQL and Redis are supported. A discovered port does not prove successful authentication: enter credentials and test the connection. Data transfer remains in the existing import services.

Development requires Rust/Cargo and a system C++ linker (MSVC Build Tools on Windows). Build with `cargo build --release --locked --manifest-path native/db-connector/Cargo.toml`. The desktop build packages the connector automatically; end users do not need Rust installed. See [native/db-connector/README.md](native/db-connector/README.md).

DNS/TCP diagnostics, database catalogs and connection timing are documented in [RUST_FEATURES.md](RUST_FEATURES.md).

## Workspace

The homepage offers Table files, Between databases and Version upgrade. A persistent navigation bar opens each workflow directly, along with SQL editor, SQL dump inspection and GraphQL. Page links use `?view=home`, `?view=files`, `?view=transfer`, `?view=upgrade`, `?view=editor` `?view=dump` and `?view=graphql`; browser Back/Forward and reload keep the selected screen. Redux retains workspace drafts and selected files; IndexedDB restores them after reload, with connection passwords cleared. Active imports and migrations keep navigation locked until they finish or stop.

The workspace lives in memory only; the header says **Not saved: kept in memory only**. Uploaded files, tables, form options, SQL tabs/history, GraphQL drafts, job references and the activity log are never written to localStorage, sessionStorage, IndexedDB or the Cache API, so a reload or closing the window starts clean. Only display preferences (language, theme, layout, last chosen DBMS) and SQL connection profiles saved on purpose (without passwords) stay in localStorage. Reload never reconnects or repeats SQL, GraphQL mutations or migration starts. See [Privacy](#privacy) for what happens on the computer.

File-based imports have four steps: optional server selection, table files, relationship review and transfer. The overview shows table, record and active relationship counts. Technical file headers can be expanded separately. The activity log is always available in the bottom panel, where it can be expanded, filtered by status and downloaded as .log. While a file import is starting or running, New session and source switching stay disabled so the active job keeps its session and progress. After a successful start response, reloading restores the existing job, progress and cancellation for all five destinations without starting another import. Job tracking stores session, engine and job IDs separately from the workspace cache. Temporary status failures keep the session locked and retry; a missing job clears its reference and asks you to check the destination before restarting. Graceful application shutdown waits for in-flight operations and SQL rollback; writes already completed in MySQL, MongoDB or Redis remain in place.

Relationship cards keep source/target tables and fields together, with full names wrapping on narrow screens. Name matches use a bidirectional marker; directed suggestions use an arrow. Search and filters narrow the list by table, kind or active state, with 50 relationships per page. Disabled links remain readable. Relationship updates run one at a time, and failed manual additions retain their selected endpoints for retry. The export plan still validates references before creating constraints.

Connected database forms include a **View structure** tree for the selected database: schemas, tables/views or collections, and reported column types. It supports search, expand/collapse, keyboard navigation, refresh and metadata JSON download. It is available for both endpoints in **Between databases** and for destination inspection during file imports. See [RUST_FEATURES.md](RUST_FEATURES.md).

## Privacy

Data stays on this computer. The page may connect only to the address it was served from (Content-Security-Policy `connect-src 'self'`), there is no analytics or telemetry, and API responses are sent with `Cache-Control: no-store`.

- **Browser:** nothing about the work is stored (see [Workspace](#workspace)). Data left by earlier versions in IndexedDB, sessionStorage or the Cache API is removed at startup. The desktop app also clears Chromium's cache and IndexedDB at start and on exit.
- **Disk:** uploaded tables are kept in one temporary folder (`DBF_SESSION_DIR`, by default `%TEMP%\dbf-inspector-sessions`; the desktop app uses `%APPDATA%\dbf inspector\sessions`) only while their session exists. Sessions are never restored after a restart. Their files are wiped on **New session**, when a new upload starts, when the page is closed or reloaded, after two idle hours, when the app exits and, after a crash, on the next start. Data tool exports and row indexes are wiped the same way.
- **Wiping:** the Rust connector (`db-connector`, command `wipe`) overwrites every file with zeros, flushes and truncates it, then deletes it. It only works inside a folder that carries the app's `.data-migrator-temp` marker and removes links without following them. Without a built connector, the gateway runs the same steps itself. On SSDs and copy-on-write volumes the drive may keep old blocks elsewhere; full-disk encryption (BitLocker) is what makes deleted data unreadable there.
- **Clear data** (header button) wipes every session, staged upload, data-tool export and finished job status on the server, then the activity log, page memory, saved SQL connection profiles and every browser store. It is refused while a transfer runs. Databases you transferred data to are not changed.

## Docker / VPS

Cloud web mode, HTTPS, password authentication and persistent session storage are documented in [DEPLOYMENT.md](DEPLOYMENT.md). Startup configuration is in Dockerfile, compose.yaml and .env.example. One instance is intended for an owner or trusted team; Rust discovery and database connections run on the server.

## Redis

source imports use hashes and support key prefixes, new-record or field-update modes, TTL, deleted records, progress and cancellation. Connection checks run in Rust. See [REDIS_IMPORT.md](REDIS_IMPORT.md) for the data format and limitations.

## Between databases

Open **Between databases** from the homepage or navigation bar. It supports MySQL/MariaDB, MongoDB, PostgreSQL, MSSQL and Redis as both sources and destinations, with object selection, plan review, progress and cancellation. **Version upgrade** copies data from an older server to an already installed newer server of the same family, with detected versions and checks before writing. Data representations and limitations are documented in [MIGRATIONS.md](MIGRATIONS.md).

## GraphQL

**POST /dbf/graphql** supports connection checks, source catalogs, migration planning, start, status and cancellation across the existing database engines. It shares plans and jobs with REST, including version upgrades. Schema: **GET /dbf/graphql/schema**. Usage, authentication and examples: [GRAPHQL.md](GRAPHQL.md).
## SQL dump inspection

Choose **SQL dump** in the navigation bar to open a UTF-8 plain-text PostgreSQL, MySQL or SQLite dump (up to 50 MB). The browser reads CREATE TABLE, ALTER TABLE ADD and DROP TABLE statements without executing SQL or uploading the file. Choose a format explicitly when a SQL file has no recognizable dump header; changing the format rereads the selected file. Table cards show columns and primary/foreign keys; selecting a table filters incoming and outgoing relationships, including composite keys. Only declared foreign keys are shown. Referenced tables missing from the dump are marked. Data-only dumps, compressed files and PostgreSQL custom archives must first be exported as plain-text SQL with schema.

## SQL editor

Choose **SQL editor** in the navigation bar for native PostgreSQL, MySQL/MariaDB and SQL Server queries. Its layout puts a schema explorer beside the editor and the results, with resizable panes. It includes confirmation before statements that are hard to undo, a read-only connection mode, a context menu in the schema tree, suggestions while typing with column types, function argument hints and dialect-aware snippets, query tabs, running the statement at the cursor (Ctrl+Enter) or the whole script (Ctrl+Shift+Enter), SQL formatting, execution plans, result-set tabs with a message log, cell selection and copying, editing of table rows through reviewed UPDATE scripts, result filtering/sorting, cell inspection and CSV/JSON export. Rust streams bounded results; the TypeScript grid virtualizes rows and columns. See [SQL_EDITOR.md](SQL_EDITOR.md) for execution semantics, limits and checks.

## DBF editor (desktop app)

Choose **DBF editor** to fix values, add records and mark records deleted right in a `.dbf` file. Use **Add folder…** to choose the folder your tables are saved in (the dialog can also create a new one). The app keeps the folder like a connection, across restarts, and lists every `.dbf` table directly inside it with its record count. Tables saved there later appear after **Refresh** or when you return to the window. Click a table to open it. **Open DBF…** still opens a single file from anywhere. The page only holds tokens for folders and files; the desktop app maps them to paths, and a table is opened by its file name inside the folder, never by a path. Removing a folder from the list leaves its files alone. The first change in each editing session copies the table, its memo and its indexes to the backup folder (**Show backups**). Searching and paging do not start a new session.

## Rust data tools

Open **Data tools** to check DBF/FPT/DBT/CDX integrity, compare SQL schemas and preview changes, reconcile migrated rows by composite keys, export CSV/Parquet, or inspect data quality. File integrity checks are also available before opening uploaded tables. Core processing runs in Rust with bounded memory, cancellable jobs and downloadable reports. See [DATA_TOOLS.md](DATA_TOOLS.md) for formats, limits, exact-value behavior and API examples.
