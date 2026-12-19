/**
 * The ER diagram's model, kept free of React and of the layout engine so it can be tested alone:
 * the connector's tables and foreign keys become nodes and edges, positions are remembered per
 * database (never with credentials), and the picture can be written out as a standalone SVG.
 */

export interface DiagramColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  ordinal: number;
  primaryKey: boolean;
}
export interface DiagramTable {
  schema: string;
  name: string;
  kind: "table" | "view" | "collection";
  columns: DiagramColumn[];
}
export interface DiagramForeignKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onDelete: string;
  onUpdate: string;
}
/** POST /dbf/native/diagram */
export interface DiagramResult {
  engine: string;
  database: string;
  truncated: boolean;
  elapsedMs: number;
  tables: DiagramTable[];
  foreignKeys: DiagramForeignKey[];
}

export interface ErColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  foreignKey: boolean;
}
export interface ErNode {
  id: string;
  schema: string;
  name: string;
  /** "ghost": a table a foreign key points at that the diagram does not hold. */
  kind: "table" | "view" | "collection" | "ghost";
  columns: ErColumn[];
}
export interface ErEdge {
  id: string;
  name: string;
  source: string;
  target: string;
  /** [referencing column, referenced column] for every pair of the key, in key order. */
  columns: [string, string][];
  onDelete: string;
  onUpdate: string;
}
export interface ErModel {
  nodes: ErNode[];
  edges: ErEdge[];
  truncated: boolean;
}
export interface Point {
  x: number;
  y: number;
}
export type Positions = Record<string, Point>;

/** A node id that two different (schema, table) pairs can never share, dots included. */
export const nodeId = (schema: string, name: string): string =>
  JSON.stringify([schema, name]);

export function buildDiagram(result: DiagramResult): ErModel {
  const nodes = new Map<string, ErNode>();
  for (const table of result.tables) {
    const id = nodeId(table.schema, table.name);
    if (nodes.has(id)) continue;
    nodes.set(id, {
      id,
      schema: table.schema,
      name: table.name,
      kind: table.kind,
      columns: [...table.columns]
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((c) => ({
          name: c.name,
          dataType: c.dataType,
          nullable: c.nullable,
          primaryKey: c.primaryKey,
          foreignKey: false,
        })),
    });
  }
  const edges: ErEdge[] = [];
  for (const [index, key] of result.foreignKeys.entries()) {
    const source = nodes.get(nodeId(key.schema, key.table));
    if (!source) continue;
    const target = nodeId(key.refSchema, key.refTable);
    let referenced = nodes.get(target);
    if (!referenced) {
      referenced = {
        id: target,
        schema: key.refSchema,
        name: key.refTable,
        kind: "ghost",
        columns: [],
      };
      nodes.set(target, referenced);
    }
    if (referenced.kind === "ghost")
      for (const name of key.refColumns)
        if (!referenced.columns.some((c) => c.name === name))
          referenced.columns.push({
            name,
            dataType: "",
            nullable: true,
            primaryKey: false,
            foreignKey: false,
          });
    for (const column of source.columns)
      if (key.columns.includes(column.name)) column.foreignKey = true;
    edges.push({
      id: `${source.id}->${target}#${index}`,
      name: key.name,
      source: source.id,
      target,
      columns: key.columns.map((c, i) => [c, key.refColumns[i] ?? ""]),
      onDelete: key.onDelete,
      onUpdate: key.onUpdate,
    });
  }
  return { nodes: [...nodes.values()], edges, truncated: result.truncated };
}

// ------------------------------------------------------------------ remembered layout

/** FNV-1a, 64 bits: a short stable name for a place, so the key itself reveals nothing. */
function hash(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    for (const byte of [code & 0xff, (code >> 8) & 0xff, code >> 16])
      h = BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, "0");
}

export interface LayoutPlace {
  engine: string;
  host?: string;
  port?: number;
  database?: string;
  /** SQLite: the desktop app's token for the file. */
  file?: string;
}

/** Where a database's diagram layout is kept: engine, host, port, database (or file) and schema, hashed. */
export function layoutKey(place: LayoutPlace, schema: string | null): string {
  const where = [
    place.engine,
    place.host ?? "",
    place.port ?? "",
    place.database ?? "",
    place.file ?? "",
    schema ?? "",
  ];
  return `dbf-inspector:er-layout:${hash(JSON.stringify(where))}`;
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const MAX_SAVED = 2000;
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** The remembered positions of tables still in the diagram; anything unreadable is ignored. Tables are
 * stored under hashes of their ids, so the browser keeps no table or schema names. */
export function savedPositions(
  storage: Store,
  key: string,
  ids: readonly string[],
): Positions {
  const out: Positions = {};
  try {
    const raw: unknown = JSON.parse(storage.getItem(key) ?? "null");
    const saved =
      raw && typeof raw === "object"
        ? (raw as { positions?: unknown }).positions
        : null;
    if (!saved || typeof saved !== "object") return out;
    for (const id of ids) {
      const point = (saved as Record<string, unknown>)[hash(id)];
      if (
        point &&
        typeof point === "object" &&
        Object.hasOwn(saved, hash(id))
      ) {
        const { x, y } = point as Record<string, unknown>;
        if (finite(x) && finite(y)) out[id] = { x, y };
      }
    }
  } catch {
    // A damaged entry means no remembered layout, not a broken page.
  }
  return out;
}

export function savePositions(
  storage: Store,
  key: string,
  positions: Positions,
): void {
  const kept: Positions = {};
  for (const [id, point] of Object.entries(positions).slice(0, MAX_SAVED))
    if (point && finite(point.x) && finite(point.y))
      kept[hash(id)] = { x: Math.round(point.x), y: Math.round(point.y) };
  try {
    storage.setItem(key, JSON.stringify({ version: 1, positions: kept }));
  } catch {
    // Storage full or blocked: the layout just is not remembered.
  }
}

export function resetPositions(storage: Store, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Nothing to forget.
  }
}

// ------------------------------------------------------------------ geometry and SVG

export const NODE_WIDTH = 260;
export const HEADER_HEIGHT = 30;
export const ROW_HEIGHT = 20;
/** Tables longer than this show the first columns and a "+N more" line. */
export const MAX_ROWS = 40;

export function nodeSize(node: ErNode): { width: number; height: number } {
  const rows =
    Math.min(node.columns.length, MAX_ROWS) +
    (node.columns.length > MAX_ROWS ? 1 : 0);
  return {
    width: NODE_WIDTH,
    height: HEADER_HEIGHT + Math.max(rows, 1) * ROW_HEIGHT + 8,
  };
}

export interface SvgTheme {
  background: string;
  card: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
}

const escape = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[c] ?? c,
  );

/** Whether the diagram spans several schemas: only then is a table's schema worth showing. */
export function multiSchema(model: ErModel): boolean {
  return new Set(model.nodes.map((n) => n.schema)).size > 1;
}

/** The schema to show beside the name, or null when every table shares it. */
export function shownSchema(node: ErNode, many: boolean): string | null {
  return many && node.schema ? node.schema : null;
}

/** A standalone SVG of the diagram as laid out: tables, their columns and one line per foreign key. */
export function toSvg(
  model: ErModel,
  positions: Positions,
  theme: SvgTheme,
): string {
  const pad = 40;
  const boxes = new Map(
    model.nodes.map((n) => {
      const at = positions[n.id] ?? { x: 0, y: 0 };
      return [n.id, { ...at, ...nodeSize(n) }];
    }),
  );
  const many = multiSchema(model);
  const all = [...boxes.values()];
  const minX = Math.min(0, ...all.map((b) => b.x)) - pad;
  const minY = Math.min(0, ...all.map((b) => b.y)) - pad;
  const width = Math.max(...all.map((b) => b.x + b.width), 0) - minX + pad;
  const height = Math.max(...all.map((b) => b.y + b.height), 0) - minY + pad;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(width)}" height="${Math.ceil(height)}" viewBox="${minX} ${minY} ${Math.ceil(width)} ${Math.ceil(height)}" font-family="Segoe UI, Arial, sans-serif" font-size="12">`,
    `<rect x="${minX}" y="${minY}" width="${Math.ceil(width)}" height="${Math.ceil(height)}" fill="${escape(theme.background)}"/>`,
  ];
  for (const edge of model.edges) {
    const a = boxes.get(edge.source);
    const b = boxes.get(edge.target);
    if (!a || !b) continue;
    let d: string;
    if (edge.source === edge.target) {
      const x = a.x + a.width;
      const y = a.y + HEADER_HEIGHT / 2;
      d = `M ${x} ${y} C ${x + 50} ${y}, ${x + 50} ${y + 40}, ${x} ${y + 40}`;
    } else {
      const forward = a.x + a.width / 2 <= b.x + b.width / 2;
      const x1 = forward ? a.x + a.width : a.x;
      const x2 = forward ? b.x : b.x + b.width;
      const y1 = a.y + HEADER_HEIGHT / 2;
      const y2 = b.y + HEADER_HEIGHT / 2;
      const bend = Math.max(40, Math.abs(x2 - x1) / 2) * (forward ? 1 : -1);
      d = `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
    }
    out.push(
      `<path d="${d}" fill="none" stroke="${escape(theme.accent)}" stroke-width="1.5"><title>${escape(edge.name)}</title></path>`,
    );
  }
  for (const node of model.nodes) {
    const box = boxes.get(node.id)!;
    const ghost = node.kind === "ghost";
    out.push(
      `<g transform="translate(${box.x} ${box.y})">`,
      `<rect width="${box.width}" height="${box.height}" rx="6" fill="${escape(theme.card)}" stroke="${escape(ghost ? theme.muted : theme.border)}"${ghost ? ' stroke-dasharray="4 3"' : ""}/>`,
      `<text x="10" y="20" font-weight="600" fill="${escape(theme.text)}">${escape(node.name)}</text>`,
    );
    const schema = shownSchema(node, many);
    if (schema)
      out.push(
        `<text x="${box.width - 10}" y="20" fill="${escape(theme.muted)}" text-anchor="end" font-size="10">${escape(schema)}</text>`,
      );
    node.columns.slice(0, MAX_ROWS).forEach((column, i) => {
      const y = HEADER_HEIGHT + i * ROW_HEIGHT + 14;
      const mark = column.primaryKey ? "PK" : column.foreignKey ? "FK" : "";
      out.push(
        `<text x="10" y="${y}" fill="${escape(theme.accent)}" font-size="10">${mark}</text>`,
        `<text x="34" y="${y}" fill="${escape(theme.text)}">${escape(column.name)}</text>`,
        `<text x="${box.width - 10}" y="${y}" fill="${escape(theme.muted)}" text-anchor="end">${escape(column.dataType)}</text>`,
      );
    });
    if (node.columns.length > MAX_ROWS)
      out.push(
        `<text x="34" y="${HEADER_HEIGHT + MAX_ROWS * ROW_HEIGHT + 14}" fill="${escape(theme.muted)}">+${node.columns.length - MAX_ROWS}</text>`,
      );
    out.push("</g>");
  }
  out.push("</svg>");
  return out.join("\n");
}
