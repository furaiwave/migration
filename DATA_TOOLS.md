# Rust data tools

Open **Data tools** in the main navigation, or use `?view=tools`. The five operations are implemented in `native/db-connector/src/tools` and ship inside the existing Rust connector executable. Build it with:

~~~sh
cargo build --release --locked --manifest-path native/db-connector/Cargo.toml
~~~

The React interface selects inputs and displays reports. NestJS manages cancellable jobs, streams database rows into temporary NDJSON snapshots using the existing source drivers, and serves downloads. File validation, schema inspection/diffing, exact value normalization, disk indexes, reconciliation, quality checks and CSV/Parquet writing run in Rust.

## File integrity before import

Choose DBF files together with matching FPT/DBT and CDX companions, then select **Check integrity**. The same action is available directly above **Open tables** in the file upload screen, before the application attempts to parse the tables.

The report includes the original filename, issue code, byte offset and, when applicable, the one-based record number and field name. Scans do not repair files or start imports. Changing selected files hides the previous inline report. Reports can be downloaded as JSON.

Checks include:

- DBF header bounds, supported layout/version, descriptor terminator, duplicate/empty field names, field offsets and lengths, NULL flag storage, record length, deletion markers, truncated records and bytes inconsistent with the declared record count. Deleted records are scanned too.
- Referenced FPT memo pointers, block header/type, payload bounds and the 64 MiB value limit.
- Referenced dBASE III/IV DBT memo blocks, lengths and terminators.
- Compact FoxPro CDX tag pointers, expression pool bounds, tree/leaf layout, overlapping packed keys, repeated tree pages, sibling pointers and record numbers outside the declared DBF range.
- Missing structural indexes and companions without a matching table are warnings.

dBASE II, dBASE III and later, dBASE 7, FoxPro and Visual FoxPro record layouts are recognized. Unsupported versions or non-compact indexes are explicitly reported; they are never reported as successfully validated.

This is a structural scan. It does not evaluate FoxPro index expressions, prove that every key matches current row values, inspect unreferenced memo allocations, reconstruct corrupted data or replace a database application's own consistency checks. Up to 200 findings are returned with full error/warning counts and an explicit truncation flag.

## Schema comparison and SQL preview

Select source and target connections and **Compare schemas**. PostgreSQL, MySQL/MariaDB and Microsoft SQL Server are supported. Choose one schema per connection; empty schema names default to `public`, `dbo` or the selected MySQL database.

Rust reads full column type declarations, nullability, defaults/generated flags, ordered primary/unique/secondary index parts and foreign key mappings/actions. The report lists missing/extra tables and columns, changed column definitions, keys and indexes.

Simple same-engine changes produce a SQL preview: creating tables, adding columns, changing types/nullability and adding ordinary indexes/primary keys. Defaults/generated columns, foreign keys, existing index changes, destructive changes and cross-engine conversions are marked for manual review. Partial/expression/include/prefix indexes are retained in the comparison and require manual SQL. `sqlComplete: false` means that the displayed SQL covers only part of the reported differences. Dependent index statements are withheld when a missing table cannot be created from the captured metadata.

SQL is never applied by this tool. Download the preview, review data conversions, dependencies, locks and permissions, then apply it separately if appropriate. Metadata only covers objects visible to the supplied accounts. An empty visible schema is not proof that no hidden objects exist. Each catalog query is bounded to 5000 returned rows; clipped/partial metadata stops comparison rather than producing a successful incomplete result.

## Post-migration row reconciliation

Select source/target tables, load their columns and explicitly choose the primary key columns. Composite keys are supported. If destination column names differ, expand **Column mapping** and enter source-to-target names:

~~~json
{"legacy_id":"id","legacy_label":"label"}
~~~

Both selected datasets must map to the same column set. Row order does not matter. Rust builds a disk-backed SQLite key index, compares SHA-256 digests of normalized rows, and reports matched, missing, extra and changed rows. Duplicate or NULL key values are reported separately and prevent `equal: true`.

Normalization uses exact decimal strings, including exponent notation, rather than floating-point conversion. Integer/decimal scale variants normalize consistently. Text identifiers retain leading zeros and whitespace. NULL, empty text and empty binary values remain distinct. Binary values are compared byte-for-byte. Boolean representations are normalized; timezone-bearing timestamps normalize to UTC, while timestamps without a timezone remain distinct from timezone-bearing timestamps. JSON objects are compared independent of property order and retain arbitrary numeric precision. Invalid typed values stop reconciliation.

Up to 100 samples identify the source or target scan row, key and involved columns. Keys longer than 512 characters and lists longer than eight column names are explicitly marked as truncated. Changed-row column lists identify compared columns, rather than claiming that every listed column differs. Counts cover the complete scan.

Pause concurrent writes on both databases for a definitive comparison. Snapshots are read sequentially and cannot establish one atomic snapshot across separate servers. PostgreSQL uses the existing source reader's repeatable-read cursor; other engines retain their existing read semantics. MongoDB EJSON documents and Redis dumps are compared in the application's existing representations, without translating them into a different data model.

## Streaming CSV and Parquet export

Select a source table/collection/key dataset, choose CSV or Parquet and run **Export data**. Use **Download export** after the job completes. The browser downloads the file directly; it does not first load the entire export into JavaScript memory.

CSV quotes and escapes every non-NULL value and header, preserves embedded quotes/newlines, uses CRLF records and represents binary values as hexadecimal. NULL is an unquoted `\N`; empty strings and the literal `\N` are quoted. Configure a CSV importer accordingly if it needs to distinguish those values.

Parquet uses native BYTE_ARRAY for binary, BOOLEAN for booleans and DOUBLE for floating-point fields. Integers, exact decimals, dates and timestamps deliberately retain their original UTF-8 text, preserving unsigned 64-bit values, arbitrary decimal precision, timezone text, unusual historical dates and fractional seconds without narrowing. Source logical column definitions are embedded in the `data-migrator.columns` file metadata. Consumers see these numeric/temporal columns as strings and can cast them after choosing suitable target types. A round-trip Rust test reads the actual Parquet file and verifies large values, NULLs and empty/nonempty binary cells.

CSV is written one row at a time. Parquet row groups flush after 1024 rows or approximately 8 MiB of value data, allowing one oversized row up to the input row limit. Failed exports remove their incomplete artifact and never overwrite an existing output.

## Data quality

Choose a source and, for duplicate detection, select its key columns. Built-in checks cover source NULL constraints and invalid integer/decimal/float, boolean, binary, JSON, date and timestamp values.

Expand **Destination rules** to specify the intended target constraints:

~~~json
[
  {"column":"label","required":true,"maxLength":100},
  {"column":"amount","kind":"decimal","precision":12,"scale":2},
  {"column":"id","kind":"integer","min":"0","max":"9223372036854775807"}
]
~~~

Rules can check required/non-NULL values, Unicode character count, an intended logical type, decimal capacity/scale and exact numeric bounds. Rules are explicit; the tool does not claim to infer every destination database constraint. `required` means non-NULL and does not reject an empty string.

Expand **Reference checks** to select child columns and a parent table identifier from the loaded source catalog:

~~~json
[
  {"columns":["customer_id"],"table":"<catalog object id>","parentColumns":["id"]}
]
~~~

Composite references work by providing ordered column lists of the same length. Parent key types normalize corresponding child values. A reference containing NULL is skipped, following ordinary nullable foreign-key behavior. Missing parents and values incompatible with the referenced key types are reported. Parent columns can contain additional fields; only the selected parent keys are needed for matching.

Quality reports include total issue, duplicate-key and orphan counts, at most 100 samples, and which checks were requested. Without selected keys, the report explicitly warns that duplicate-key detection was not run.

## Job lifetime and resource bounds

- Two heavy jobs/scans at once; at most 100 retained database-job reports.
- 1 TB total serialized input per database job; 64 MiB per NDJSON row; at most 512 columns.
- Integrity uploads accept at most 120 files; the existing file import screen retains its 30-table limit.
- Disk-backed SQLite indexes use a 16 MiB page cache and file-based temporary storage.
- Original snapshots plus an index and/or export require additional disk space. Memory is bounded by current rows, driver batches, the SQLite cache and a Parquet row group.
- Intermediate snapshots/indexes/manifests are deleted before the job is published as finished. A successful export remains downloadable for one hour; downloading renews that deadline.
- Reports/job IDs live in server memory. Restarting the gateway expires them. Job directories left by a previous run are overwritten and deleted at startup; finished exports are wiped after their download hour or by **Clear data**.
- Connection secrets travel through memory/stdin, never connector arguments or manifests. Row snapshots contain the selected source data and live in private temporary job directories.
- Stop aborts readers and terminates the Rust child. It does not write to source/target databases. Nothing is kept across a reload: drafts and job IDs live in page memory, and a reload never starts another operation.

## HTTP API

`POST /dbf/tools/integrity` accepts multipart `files` and returns the Rust structural report.

Database operations use:

~~~text
POST   /dbf/tools/jobs
GET    /dbf/tools/jobs/:id
DELETE /dbf/tools/jobs/:id
GET    /dbf/tools/jobs/:id/export
~~~

Start request:

~~~json
{
  "request": {
    "operation": "reconcile",
    "source": {"connection": {"engine":"postgres","host":"localhost","port":5432,"user":"operator","password":"<memory only>","database":"legacy"}, "objectId":"<catalog id>"},
    "target": {"connection": {"engine":"postgres","host":"localhost","port":5432,"user":"operator","password":"<memory only>","database":"destination"}, "objectId":"<catalog id>"},
    "keys": ["id"]
  }
}
~~~

Other operations are `quality`, `export` and `schemaCompare`. Job states are `running`, `done`, `failed` and `cancelled`. The API accepts logical inputs, never arbitrary filesystem paths; the gateway creates all paths used in Rust manifests.

## Validation

~~~sh
cargo test --locked --manifest-path native/db-connector/Cargo.toml
cargo clippy --locked --manifest-path native/db-connector/Cargo.toml --all-targets -- -D warnings
npm --prefix migration-gateway test -- --runInBand
npm --prefix migration-gateway run build
node migration-gateway/scripts/smoke-data-tools.cjs
npm --prefix client run build
node client/scripts/smoke-data-tools.cjs
~~~

The HTTP smoke test uses the real compiled Rust connector and HTTP endpoints with deterministic database-reader fixtures. It does not require or modify a live database. Live metadata queries against all three SQL server families should additionally be checked with representative databases and account permissions before relying on a production schema migration plan.
