# ER Diagram Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reverse-engineer the SQL editor's connected database into an interactive, exportable ER diagram.

**Architecture:** A new Rust connector request returns tables, primary keys and foreign keys; the gateway forwards it; a lazy client page builds a graph model, lays it out with ELK, renders it with React Flow, remembers positions and exports SVG/PNG/PDF.

**Tech Stack:** Rust (rusqlite, tokio-postgres, mysql_async, tiberius), NestJS, React 19, `@xyflow/react`, `elkjs`.

**Spec:** `docs/superpowers/specs/2026-12-19-er-diagram-design.md`

## Global Constraints

- Limits: 1000 tables, 20 000 columns, 5000 foreign keys, 8 MB response → `truncated: true`.
- Diagram code (React Flow, ELK) only in a lazy chunk; the main bundle must not import them.
- Saved layout stores only positions keyed by a hash of `engine|host|port|database|schema`; never credentials.
- No commits; stay on `main`. All strings in 10 languages.

## Review Focus

1. Composite foreign keys must be one edge with all column pairs, not N edges — test in Task 1 (Rust SQLite) and Task 3 (model).
2. A foreign key to a table outside the chosen schema / truncated set: edge to a "ghost" node labelled with the referenced name, not dropped silently — Task 3.
3. Same table name in two schemas (PG/MSSQL) must stay two nodes — Task 3.
4. Hundreds of tables: layout must not block the UI (worker) — Task 4 smoke with 300 tables.
5. Saved positions for a table that no longer exists are ignored; new tables get laid out — Task 3.

---

### Task 1: Connector `diagram` request
**Files:** `native/db-connector/src/diagram.rs` (new), `src/main.rs`, `src/diagram_tests.rs` (new).
- Produces JSON `{ engine, database, tables:[{schema,name,kind,columns:[{name,dataType,nullable,ordinal,primaryKey}]}], foreignKeys:[{name,schema,table,columns,refSchema,refTable,refColumns,onDelete,onUpdate}], truncated, elapsedMs }`.
- [ ] SQLite test (fixture with PK, composite FK, self-reference, view) RED → implement SQLite + PG/MySQL/MSSQL queries → GREEN. 20 s timeout message `Reading the database diagram timed out`.

### Task 2: Gateway route
**Files:** `migration-gateway/src/dbf/native-connector.{service,controller}.ts` (+ specs), `src/types` as needed.
- `POST /dbf/native/diagram` body = inspect DTO + optional `schema`; result validated (`diagramResult`).
- [ ] Spec: spawn mock returns diagram → passed through; invalid shape → 503; web SQLite refused.

### Task 3: Client model + persistence (pure)
**Files:** `client/src/lib/erDiagram.ts`, `client/scripts/test-er-diagram.cjs`.
- `buildDiagram(result) → { nodes, edges }` (node id `schema.table`, ghost nodes for missing refs, one edge per FK with column pairs), `layoutKey(connection, schema)`, `savedPositions/savePositions/resetPositions`, `toSvg(model, positions, theme) → string`.
- [ ] Tests for Review Focus 1, 2, 3, 5 and SVG containing every table name, escaped.

### Task 4: Client page
**Files:** `client/src/components/ErDiagramPanel.tsx` (lazy), `client/src/workers/erLayout.worker.ts`, `SqlWorkspace.tsx` (button), `client.ts` route, i18n, `client/scripts/smoke-er-diagram.cjs`.
- [ ] Smoke: mocked API with 300 tables → nodes rendered, UI responsive while laying out, search focuses a table, hover highlights edges, export SVG/PNG produce downloads, positions persist across reload, "Reset layout".

### Task 5: End to end + suites
- [ ] Desktop E2E on a SQLite fixture with FKs; full suites; `npm run dist`.
