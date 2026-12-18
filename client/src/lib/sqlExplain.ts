import type { QueryReport, SqlDialect } from "@/api/sql-editor.types";

/** One step of an execution plan, whichever engine produced it. */
export interface PlanNode {
  label: string;
  /** Table, index or other object the step reads. */
  object?: string;
  details: string[];
  /** Estimated rows the step returns. */
  rows?: number;
  /** Estimated total cost, in the engine's own units, including the steps below it. */
  cost?: number;
  /** Measured time in milliseconds and rows, when the plan was taken while running the query. */
  actualMs?: number;
  actualRows?: number;
  children: PlanNode[];
}
export interface QueryPlan {
  engine: SqlDialect;
  analyzed: boolean;
  roots: PlanNode[];
  /** Planning and execution summary lines, such as "Execution Time: 1.2 ms". */
  summary: string[];
  /** The plan as the engine returned it, for copying. */
  raw: string;
}

/** Whether the engine can measure a plan by running the statement (EXPLAIN ANALYZE). */
export const canAnalyze = (engine: SqlDialect) => engine === "postgres" || engine === "mssql";
/** SQL Server only gives plans by running the statement in this editor. */
export const explainRuns = (engine: SqlDialect, analyze: boolean) => engine === "mssql" || analyze;

/** The SQL that asks the engine for the plan of one statement. */
export function explainSql(engine: SqlDialect, statement: string, analyze: boolean): string {
  const sql = statement.trim().replace(/;+\s*$/, "");
  switch (engine) {
    case "postgres":
      return "EXPLAIN (FORMAT JSON" + (analyze ? ", ANALYZE, BUFFERS" : "") + ") " + sql;
    case "mysql":
      return "EXPLAIN FORMAT=JSON " + sql;
    case "sqlite":
      return "EXPLAIN QUERY PLAN " + sql;
    case "mssql":
      // SHOWPLAN must be alone in its batch and each run is one batch, so the plan is measured.
      return "SET STATISTICS XML ON;\n" + sql + ";\nSET STATISTICS XML OFF;";
  }
}

const num = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const text = (value: unknown) =>
  typeof value === "string" ? value : Array.isArray(value) ? value.join(", ") : String(value);

function postgresNode(plan: Record<string, unknown>): PlanNode {
  const relation = plan["Relation Name"] as string | undefined;
  const alias = plan["Alias"] as string | undefined;
  const object = relation
    ? (plan["Schema"] ? plan["Schema"] + "." : "") + relation + (alias && alias !== relation ? " " + alias : "")
    : (plan["CTE Name"] as string | undefined) ?? (plan["Function Name"] as string | undefined);
  const details: string[] = [];
  for (const key of [
    "Index Name", "Join Type", "Strategy", "Parent Relationship", "Sort Key", "Group Key",
    "Hash Cond", "Merge Cond", "Index Cond", "Recheck Cond", "Join Filter", "Filter", "Output",
  ])
    if (plan[key] !== undefined) details.push(key + ": " + text(plan[key]));
  const removed = num(plan["Rows Removed by Filter"]);
  if (removed) details.push("Rows Removed by Filter: " + removed);
  const loops = num(plan["Actual Loops"]);
  if (loops && loops > 1) details.push("Loops: " + loops);
  const actual = num(plan["Actual Total Time"]);
  const children = Array.isArray(plan["Plans"]) ? (plan["Plans"] as Record<string, unknown>[]) : [];
  return {
    label: String(plan["Node Type"] ?? "Plan"),
    object,
    details,
    rows: num(plan["Plan Rows"]),
    cost: num(plan["Total Cost"]),
    actualMs: actual === undefined ? undefined : actual * (loops ?? 1),
    actualRows: num(plan["Actual Rows"]),
    children: children.map(postgresNode),
  };
}

// MySQL JSON plans nest steps under these keys; the rest of each object describes the step.
const MYSQL_STEPS: Record<string, string> = {
  query_block: "Query block",
  nested_loop: "Nested loop",
  ordering_operation: "Sort",
  grouping_operation: "Group",
  duplicates_removal: "Remove duplicates",
  union_result: "Union",
  windowing: "Window",
  buffer_result: "Buffer",
  materialized_from_subquery: "Materialize subquery",
  attached_subqueries: "Subqueries",
  optimized_away_subqueries: "Subqueries optimized away",
  order_by_subqueries: "ORDER BY subqueries",
  group_by_subqueries: "GROUP BY subqueries",
  query_specifications: "Query",
  table: "Table",
};
function mysqlNodes(key: string, value: unknown): PlanNode[] {
  if (Array.isArray(value)) {
    const items = value.flatMap((item) => mysqlNodes(key === "nested_loop" ? "" : key, item));
    return key === "nested_loop" ? [{ label: MYSQL_STEPS.nested_loop, details: [], children: items }] : items;
  }
  if (!value || typeof value !== "object") return [];
  const step = value as Record<string, unknown>;
  // A wrapper such as {"table": {...}} inside nested_loop.
  if (!key) return Object.entries(step).flatMap(([k, v]) => (k in MYSQL_STEPS ? mysqlNodes(k, v) : []));
  const costs = (step.cost_info ?? {}) as Record<string, unknown>;
  const details: string[] = [];
  for (const k of ["access_type", "key", "used_key_parts", "possible_keys", "ref", "attached_condition", "using_filesort", "using_temporary_table", "message"])
    if (step[k] !== undefined && step[k] !== false) details.push(k.replaceAll("_", " ") + ": " + text(step[k]));
  const children = Object.entries(step).flatMap(([k, v]) => (k in MYSQL_STEPS ? mysqlNodes(k, v) : []));
  const label =
    key === "query_block" && step.select_id !== undefined
      ? MYSQL_STEPS.query_block + " #" + step.select_id
      : key === "table"
        ? String(step.access_type ?? "").toUpperCase() === "ALL" ? "Full table scan" : "Table access"
        : MYSQL_STEPS[key] ?? key;
  return [{
    label,
    object: typeof step.table_name === "string" ? step.table_name : undefined,
    details,
    rows: num(step.rows_produced_per_join ?? step.rows_examined_per_scan),
    cost: num(costs.query_cost ?? costs.prefix_cost),
    children,
  }];
}

function sqliteNodes(rows: (string | null)[][]): PlanNode[] {
  // Columns: id, parent, notused, detail.
  const nodes = new Map<string, PlanNode>();
  const roots: PlanNode[] = [];
  for (const row of rows) {
    const node: PlanNode = { label: row[3] ?? "", details: [], children: [] };
    nodes.set(row[0] ?? "", node);
    const parent = nodes.get(row[1] ?? "");
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}

function mssqlNodes(xml: string): PlanNode[] {
  if (typeof DOMParser === "undefined") return [];
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const convert = (op: Element): PlanNode => {
    // The first Object below this operator and above any nested operator names what it reads.
    const own = (selector: string) =>
      Array.from(op.getElementsByTagName(selector)).find((e) => e.closest("RelOp") === op);
    const object = own("Object");
    const name = object
      ? ["Schema", "Table", "Index"].map((a) => object.getAttribute(a)).filter(Boolean).join(".").replace(/[[\]]/g, "")
      : undefined;
    const runtime = Array.from(op.getElementsByTagName("RunTimeCountersPerThread")).filter(
      (e) => e.closest("RelOp") === op,
    );
    const actualRows = runtime.length
      ? runtime.reduce((sum, e) => sum + (num(e.getAttribute("ActualRows")) ?? 0), 0)
      : undefined;
    const elapsed = runtime.map((e) => num(e.getAttribute("ActualElapsedms"))).filter((v) => v !== undefined) as number[];
    const logical = op.getAttribute("LogicalOp");
    const physical = op.getAttribute("PhysicalOp") ?? "Operator";
    const children = Array.from(op.getElementsByTagName("RelOp")).filter((e) => e.parentElement?.closest("RelOp") === op);
    return {
      label: physical,
      object: name || undefined,
      details: logical && logical !== physical ? ["Logical operation: " + logical] : [],
      rows: num(op.getAttribute("EstimateRows")),
      cost: num(op.getAttribute("EstimatedTotalSubtreeCost")),
      actualRows,
      actualMs: elapsed.length ? Math.max(...elapsed) : undefined,
      children: children.map(convert),
    };
  };
  return Array.from(document.getElementsByTagName("RelOp"))
    .filter((op) => !op.parentElement?.closest("RelOp"))
    .map(convert);
}

/** Reads the plan out of the report of explainSql, or returns null when it holds none. */
export function parsePlan(engine: SqlDialect, report: QueryReport, analyzed: boolean): QueryPlan | null {
  const sets = report.sets.filter((set) => set.columns.length);
  if (engine === "sqlite") {
    const set = sets[0];
    if (!set) return null;
    return {
      engine, analyzed, summary: [], roots: sqliteNodes(set.rows),
      raw: set.rows.map((row) => row[3]).join("\n"),
    };
  }
  if (engine === "mssql") {
    const set = sets.findLast((s) => /showplan/i.test(s.columns[0]?.name ?? ""));
    const raw = set?.rows[0]?.[0];
    if (!raw) return null;
    return { engine, analyzed: true, summary: [], roots: mssqlNodes(raw), raw };
  }
  const raw = sets[0]?.rows.map((row) => row[0] ?? "").join("\n");
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (engine === "postgres") {
    const entry = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
    if (!entry?.Plan) return null;
    const summary = ["Planning Time", "Execution Time"]
      .filter((k) => entry[k] !== undefined)
      .map((k) => k + ": " + entry[k] + " ms");
    return {
      engine, analyzed, summary, raw: JSON.stringify(data, null, 2),
      roots: [postgresNode(entry.Plan as Record<string, unknown>)],
    };
  }
  return { engine, analyzed: false, summary: [], raw: JSON.stringify(data, null, 2), roots: mysqlNodes("query_block", (data as Record<string, unknown>).query_block) };
}

/** Every node of a plan with its depth, top to bottom, for a flat tree view. */
export function flattenPlan(roots: readonly PlanNode[]): { node: PlanNode; depth: number }[] {
  const out: { node: PlanNode; depth: number }[] = [];
  const walk = (node: PlanNode, depth: number) => {
    out.push({ node, depth });
    node.children.forEach((child) => walk(child, depth + 1));
  };
  roots.forEach((root) => walk(root, 0));
  return out;
}
