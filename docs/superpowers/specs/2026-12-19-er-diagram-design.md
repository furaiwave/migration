# ER diagram (reverse engineering) — design

Date: 2026-12-19. The user asked for a diagram like MySQL Workbench's Reverse Engineer: pick a database, take all its tables, draw the diagram. Asked whether it is view-only or must be saved and shared, they answered "ДА" to saving and sharing (export, remembered layout), which I take as approval of the design I proposed.

## Intent

Understand an unfamiliar or inherited database at a glance — which tables exist, their keys and how they reference each other — and hand that picture to other people.

## Goals

- From the SQL editor's connected database (MySQL/MariaDB, PostgreSQL, SQL Server, SQLite; MongoDB collections without relations), build a diagram of every table and view.
- Boxes: table name, columns with types, PK / FK / NOT NULL marks. Lines: foreign keys, many-to-one, labelled with the constraint name; composite keys as one line.
- Automatic layout that keeps related tables together; drag boxes, pan, zoom with the wheel, minimap, search a table, highlight a table's relations on hover/selection.
- Selecting a table shows its details and "Open in editor" (`SELECT * FROM …` in a new editor tab).
- Export PNG and SVG; PDF through the system print dialog. Remember box positions per connection + database + schema (local storage), with "Reset layout".

## Non-goals

- Editing the schema or generating DDL (forward engineering, synchronisation).
- Indexes, triggers, routines on the diagram.
- DBF session tables (they have their own relationship graph).

## Anti-goals

- A line drawn for a relation that does not exist, or a real foreign key missing without a "truncated" warning.
- The editor or app freezing on a database with hundreds of tables.
- Credentials or connection details stored with the saved layout.

## Approaches considered

1. **Own SVG renderer and simple grid layout** — no dependencies, but dragging/zooming/minimap/edge routing all hand-written; layouts of 100+ tables read poorly.
2. **React Flow (`@xyflow/react`) + ELK (`elkjs`) layered layout (chosen)** — mature pan/zoom/drag/minimap, orthogonal edge routing from ELK; ~0.3 MB + ~1.4 MB, loaded only on the diagram page (lazy chunk), so the rest of the app does not grow.
3. **Generate Mermaid/DBML text and render it** — quick, but no interaction and poor layout on large schemas.

## Design

### Connector (Rust, `native/db-connector`)
- New request `diagram { connection, schema? }` → `{ engine, database, tables: [{ schema, name, kind, columns: [{ name, dataType, nullable, ordinal, primaryKey }] }], foreignKeys: [{ name, schema, table, columns, refSchema, refTable, refColumns, onDelete, onUpdate }], truncated, elapsedMs }`.
- Limits: 1000 tables, 20 000 columns, 5000 foreign keys, 8 MB response; `truncated: true` beyond them.
- PK and FK from `information_schema` (PostgreSQL, MySQL), `sys.*` (SQL Server), `pragma_table_xinfo` + `pragma_foreign_key_list` (SQLite). MongoDB: collections only, no keys.
- Gateway: `POST /dbf/native/diagram` passes the same connection DTO as inspect (SQLite by token).

### Client
- `ErDiagramPanel` (lazy): opened from a "Diagram" button in the SQL editor's schema tree header for the connected database; a schema selector for PostgreSQL / SQL Server (default: all non-system schemas).
- Layout: ELK layered, left→right, computed in a Web Worker when the user has no saved positions; saved positions win, new tables get laid out.
- Exports: SVG built from the laid-out model (not a DOM screenshot), PNG rendered from that SVG on a canvas at 2×; PDF via a print-only view of the SVG.
- Saved layout key: `engine|host|port|database|schema` hashed; value = `{ [schema.table]: {x,y} }` only.
- All strings in the 10 languages; light and dark themes follow the app palette.

## Testing
- Rust: SQLite diagram test (PK, composite FK, FK to another table, no FK lines for views); SQL text for other engines covered by unit tests of the row → model mapping.
- Gateway: route passes through, validation, web SQLite refusal.
- Client: unit tests for model building (composite FK = one edge, missing referenced table), layout persistence; browser smoke with mocked API: diagram renders N nodes / M edges, search focuses a table, export produces SVG text containing every table name.
- Desktop E2E on a SQLite fixture with foreign keys.

## Left to the builder
- Exact visual styling of nodes within the design system; ELK options tuning.
