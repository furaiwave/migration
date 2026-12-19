// The ER diagram of the SQL editor's connected database ("reverse engineering"): every table with its
// keys, one line per foreign key, laid out automatically, dragged by hand, remembered and exported.
// Loaded on demand: React Flow and ELK never reach the main bundle.
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./er-diagram.css";
import { FileCode2, FileImage, Printer, RotateCcw, Search, X } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/client/client";
import { translate, useLanguage } from "@/i18n";
import { errorMessage } from "@/lib/errors";
import {
  buildDiagram,
  layoutKey,
  nodeSize,
  MAX_ROWS,
  resetPositions,
  savedPositions,
  savePositions,
  multiSchema,
  shownSchema,
  toSvg,
  type ErModel,
  type ErNode,
  type Positions,
  type SvgTheme,
} from "@/lib/erDiagram";
import { connectionBody } from "@/lib/sqlEditor";
import type { EditorConnection } from "@/api/sql-editor.types";
import type { LayoutReply, LayoutRequest } from "@/workers/erLayout.worker";

export interface ErDiagramPanelProps {
  connection: EditorConnection;
  readOnly: boolean;
  /** Schemas the editor already knows, offered before the diagram has loaded. */
  schemas: readonly string[];
  onClose(): void;
  /** "Open in editor": the table's schema and name. */
  onOpenTable(schema: string, name: string): void;
}

type TableNodeData = { node: ErNode; showSchema: boolean };
type TableFlowNode = Node<TableNodeData, "table">;

const TableNode = memo(function TableNode({ data }: NodeProps<TableFlowNode>) {
  const { node } = data;
  const schema = shownSchema(node, data.showSchema);
  return (
    <div className="er-table" title={node.kind === "ghost" ? translate("Not in this diagram") : undefined}>
      <Handle type="target" position={Position.Left} className="er-handle" isConnectable={false} />
      <div className="er-table-head">
        <strong>{node.name}</strong>
        {schema && <span>{schema}</span>}
        {node.kind === "view" && <em>{translate("view")}</em>}
      </div>
      <ul>
        {node.columns.slice(0, MAX_ROWS).map((column) => (
          <li key={column.name}>
            <b>{column.primaryKey ? "PK" : column.foreignKey ? "FK" : ""}</b>
            <span className={column.nullable ? undefined : "er-required"}>{column.name}</span>
            <i>{column.dataType}</i>
          </li>
        ))}
        {node.columns.length > MAX_ROWS && <li className="er-more">+{node.columns.length - MAX_ROWS}</li>}
      </ul>
      <Handle type="source" position={Position.Right} className="er-handle" isConnectable={false} />
    </div>
  );
});
const nodeTypes = { table: TableNode };

/** Turns a CSS colour (oklch included) into #rrggbb, which every SVG viewer understands. */
function hex(color: string, fallback: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context || !color.trim()) return fallback;
  context.fillStyle = fallback;
  context.fillStyle = color.trim();
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
}
function exportTheme(): SvgTheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => hex(style.getPropertyValue(name), fallback);
  return {
    background: read("--background", "#ffffff"),
    card: read("--card", "#ffffff"),
    border: read("--border", "#cccccc"),
    text: read("--foreground", "#111111"),
    muted: read("--muted-foreground", "#666666"),
    accent: read("--primary", "#2563eb"),
  };
}
function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
const fileStem = (database: string) => (database.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "database") + "-diagram";

function Diagram({ connection, readOnly, schemas, onClose, onOpenTable }: ErDiagramPanelProps) {
  useLanguage();
  const flow = useReactFlow<TableFlowNode>();
  // A modal <dialog>: the browser keeps focus inside, makes the rest of the app inert and turns
  // Escape into "cancel".
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    return () => element.close();
  }, []);
  const [schema, setSchema] = useState<string | null>(null);
  const [model, setModel] = useState<ErModel | null>(null);
  const [failed, setFailed] = useState(false);
  /** The model and layout run last placed on the canvas. */
  const [placed, setPlaced] = useState<{ model: ErModel; run: number } | null>(null);
  const [error, setError] = useState("");
  const [nodes, setNodes, onNodesChange] = useNodesState<TableFlowNode>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [layoutRun, setLayoutRun] = useState(0);
  const worker = useRef<Worker | null>(null);
  const request = useRef(0);
  const schemaPicker = connection.engine === "postgres" || connection.engine === "mssql";
  const key = layoutKey(
    connection.engine === "sqlite"
      ? { engine: "sqlite", file: connection.file }
      : { engine: connection.engine, host: connection.host, port: connection.port, database: connection.database },
    schema,
  );

  useEffect(() => {
    worker.current = new Worker(new URL("../workers/erLayout.worker.ts", import.meta.url), { type: "module" });
    return () => worker.current?.terminate();
  }, []);

  // Read the diagram whenever the schema changes.
  useEffect(() => {
    const controller = new AbortController();
    apiRequest("POST /dbf/native/diagram", {
      body: { ...connectionBody(connection, readOnly), ...(schema ? { schema } : {}) },
      signal: controller.signal,
    })
      .then((result) => setModel(buildDiagram(result)))
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(e));
        setFailed(true);
      });
    return () => controller.abort();
  }, [connection, readOnly, schema]);

  // Lay out what has no remembered place, in the worker.
  useEffect(() => {
    if (!model) return;
    const saved = savedPositions(localStorage, key, model.nodes.map((n) => n.id));
    const many = multiSchema(model);
    const place = (positions: Positions) => {
      setNodes(
        model.nodes.map((node) => ({
          id: node.id,
          type: "table",
          position: positions[node.id] ?? { x: 0, y: 0 },
          className: node.kind === "ghost" ? "is-ghost" : node.kind === "view" ? "is-view" : undefined,
          data: { node, showSchema: many },
          ...nodeSize(node),
        })),
      );
      setPlaced({ model, run: layoutRun });
      requestAnimationFrame(() => void flow.fitView({ padding: 0.08, maxZoom: 1 }));
    };
    const missing = model.nodes.filter((n) => !saved[n.id]);
    if (missing.length === 0) return place(saved);
    const id = ++request.current;
    const message: LayoutRequest = {
      id,
      nodes: model.nodes.map((n) => ({ id: n.id, ...nodeSize(n) })),
      edges: model.edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
    };
    const target = worker.current;
    if (!target) return;
    const listen = (event: MessageEvent<LayoutReply>) => {
      if (event.data.id !== id) return;
      target.removeEventListener("message", listen);
      if ("error" in event.data) {
        setError(event.data.error);
        setFailed(true);
        return;
      }
      const laid = event.data.positions;
      // Remembered tables stay put; new ones are placed to the right of them.
      const keptRight = Math.max(-Infinity, ...model.nodes.filter((n) => saved[n.id]).map((n) => saved[n.id].x + nodeSize(n).width));
      const newLeft = Math.min(...missing.map((n) => laid[n.id]?.x ?? 0));
      const shift = Number.isFinite(keptRight) ? keptRight + 120 - newLeft : 0;
      const positions: Positions = { ...saved };
      for (const n of missing) positions[n.id] = { x: (laid[n.id]?.x ?? 0) + shift, y: laid[n.id]?.y ?? 0 };
      place(positions);
    };
    target.addEventListener("message", listen);
    target.postMessage(message);
    return () => target.removeEventListener("message", listen);
  }, [model, key, layoutRun, setNodes, flow]);

  const status = failed ? "error" : !model ? "loading" : placed?.model === model && placed.run === layoutRun ? "ready" : "layout";
  const active = hovered ?? selected;
  const related = useMemo(() => {
    const out = new Set<string>();
    if (!model || !active) return out;
    for (const edge of model.edges) if (edge.source === active || edge.target === active) out.add(edge.source).add(edge.target);
    return out;
  }, [model, active]);

  const shownNodes = useMemo(
    () =>
      nodes.map((n) => {
        const base = n.data.node.kind === "ghost" ? "is-ghost" : n.data.node.kind === "view" ? "is-view" : "";
        const mark = active ? (n.id === active || related.has(n.id) ? " is-related" : " is-dim") : "";
        return { ...n, selected: n.id === selected, className: (base + mark).trim() || undefined };
      }),
    [nodes, active, related, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      (model?.edges ?? []).map((e) => {
        const lit = active !== null && (e.source === active || e.target === active);
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          type: "smoothstep",
          className: lit ? "is-related" : active ? "is-dim" : undefined,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          ariaLabel: `${e.name}: ${e.columns.map(([a, b]) => `${a} → ${b}`).join(", ")}`,
          // The constraint's name, on the lines of the table being looked at only: on every line
          // of a large diagram it would be noise.
          label: lit && e.name ? e.name : undefined,
        };
      }),
    [model, active],
  );

  const positionsNow = useCallback((): Positions => Object.fromEntries(flow.getNodes().map((n) => [n.id, n.position])), [flow]);

  const focus = (id: string) => {
    setSelected(id);
    void flow.fitView({ nodes: [{ id }], duration: 300, maxZoom: 1.1 });
  };
  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    if (!model) return;
    const needle = search.trim().toLowerCase();
    if (!needle) return;
    const match =
      model.nodes.find((n) => n.name.toLowerCase() === needle || `${n.schema}.${n.name}`.toLowerCase() === needle) ??
      model.nodes.find((n) => n.name.toLowerCase().includes(needle));
    if (match) focus(match.id);
  };

  const exportSvg = () => {
    if (!model) return;
    download(fileStem(connection.database) + ".svg", new Blob([toSvg(model, positionsNow(), exportTheme())], { type: "image/svg+xml" }));
  };
  const exportPng = async () => {
    if (!model) return;
    const svg = toSvg(model, positionsNow(), exportTheme());
    const [, w, h] = /width="(\d+)" height="(\d+)"/.exec(svg) ?? [];
    const width = Number(w) || 1;
    const height = Number(h) || 1;
    // Twice the size where browsers allow it: canvases stop at about 16k pixels a side.
    const scale = Math.max(0.1, Math.min(2, 16000 / width, 16000 / height, Math.sqrt(120_000_000 / (width * height))));
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext("2d");
      if (!context) throw new Error(translate("The picture could not be made"));
      context.scale(scale, scale);
      context.drawImage(image, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error(translate("The picture could not be made"));
      download(fileStem(connection.database) + ".png", blob);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      URL.revokeObjectURL(url);
    }
  };
  const print = () => {
    if (!model) return;
    const frame = document.createElement("iframe");
    frame.style.cssText = "position:fixed;width:0;height:0;border:0;left:-10000px";
    frame.srcdoc = `<!doctype html><html><head><title>${fileStem(connection.database)}</title><style>@page{size:landscape;margin:10mm}html,body{margin:0}svg{width:100%;height:auto}</style></head><body>${toSvg(model, positionsNow(), exportTheme())}</body></html>`;
    frame.onload = () => {
      frame.contentWindow?.addEventListener("afterprint", () => frame.remove(), { once: true });
      frame.contentWindow?.print();
      setTimeout(() => frame.remove(), 60_000);
    };
    document.body.append(frame);
  };
  const resetLayout = () => {
    resetPositions(localStorage, key);
    setLayoutRun((n) => n + 1);
  };

  const details = model?.nodes.find((n) => n.id === selected) ?? null;
  const outgoing = details ? (model?.edges ?? []).filter((e) => e.source === details.id) : [];
  const incoming = details ? (model?.edges ?? []).filter((e) => e.target === details.id && e.source !== details.id) : [];
  const title = (id: string) => {
    const node = model?.nodes.find((n) => n.id === id);
    return node ? (model && shownSchema(node, multiSchema(model)) ? `${node.schema}.${node.name}` : node.name) : id;
  };
  const schemaChoices = [...new Set([...schemas, ...(model?.nodes.map((n) => n.schema) ?? [])])].filter(Boolean).sort();
  const tables = model?.nodes.filter((n) => n.kind !== "ghost").length ?? 0;

  return (
    <dialog
      ref={dialog}
      className="er-diagram"
      aria-label={translate("Database diagram")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="er-toolbar">
        <div className="er-title">
          <h2>{translate("Database diagram")}</h2>
          <span>{connection.engine === "sqlite" ? connection.fileName : connection.database}</span>
        </div>
        {schemaPicker && (
          <label className="er-field">
            {translate("Schema")}
            <select value={schema ?? ""} onChange={(e) => {
              setSchema(e.target.value || null);
              setModel(null);
              setFailed(false);
              setError("");
              setSelected(null);
            }} disabled={status === "loading"}>
              <option value="">{translate("All schemas")}</option>
              {schemaChoices.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
        )}
        <form className="er-search" onSubmit={submitSearch} role="search">
          <Search size={14} aria-hidden />
          <input
            data-er-search
            list="er-tables"
            value={search}
            placeholder={translate("Find a table")}
            aria-label={translate("Find a table")}
            onChange={(e) => setSearch(e.target.value)}
          />
          <datalist id="er-tables">
            {model?.nodes.slice(0, 1000).map((n) => (
              <option key={n.id} value={n.name} />
            ))}
          </datalist>
        </form>
        <div className="er-actions">
          <Button type="button" variant="outline" size="sm" data-er-reset disabled={status !== "ready"} onClick={resetLayout}>
            <RotateCcw /> {translate("Reset layout")}
          </Button>
          <Button type="button" variant="outline" size="sm" data-er-export="svg" disabled={status !== "ready"} onClick={exportSvg}>
            <FileCode2 /> SVG
          </Button>
          <Button type="button" variant="outline" size="sm" data-er-export="png" disabled={status !== "ready"} onClick={() => void exportPng()}>
            <FileImage /> PNG
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={status !== "ready"} onClick={print}>
            <Printer /> {translate("Print or save as PDF")}
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={translate("Close")} title={translate("Close")} onClick={onClose}>
            <X />
          </Button>
        </div>
      </header>
      <p className="er-status" role="status">
        {status === "loading"
          ? translate("Reading the database diagram…")
          : status === "layout"
            ? translate("Laying out {0} tables…", [tables])
            : model
              ? translate("{0} tables, {1} relations", [tables, model.edges.length])
              : ""}
        {model?.truncated && <span> {translate("Only part of the database is shown. Choose a schema to see the rest.")}</span>}
      </p>
      {error && (
        <p role="alert" className="er-error">
          {translate(error)}
        </p>
      )}
      <div className="er-body">
        <div className="er-canvas">
          {status !== "error" && model && model.nodes.length === 0 && <p className="er-empty">{translate("There are no tables to draw")}</p>}
          <ReactFlow<TableFlowNode>
            nodes={shownNodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onNodeClick={(_, node) => setSelected(node.id)}
            onPaneClick={() => setSelected(null)}
            onNodeMouseEnter={(_, node) => setHovered(node.id)}
            onNodeMouseLeave={() => setHovered(null)}
            onNodeDragStop={(_, __, dragged) => {
              // The last move may not be in the store yet: take the dragged nodes from the event.
              const positions = positionsNow();
              for (const node of dragged) positions[node.id] = node.position;
              savePositions(localStorage, key, positions);
            }}
            nodesConnectable={false}
            edgesFocusable={false}
            elementsSelectable
            minZoom={0.05}
            maxZoom={2}
            forceColorMode={document.documentElement.classList.contains("dark") ? "dark" : "light"}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={24} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeStrokeWidth={2} />
          </ReactFlow>
        </div>
        {details && (
          <aside className="er-details" data-er-details>
            <header>
              <h3>{details.name}</h3>
              <Button type="button" variant="ghost" size="icon-xs" data-er-clear aria-label={translate("Close")} onClick={() => setSelected(null)}>
                <X />
              </Button>
            </header>
            <p className="er-muted">
              {details.schema ? details.schema + " · " : ""}
              {details.kind === "ghost" ? translate("Not in this diagram") : details.kind === "view" ? translate("view") : translate("table")}
            </p>
            {details.kind !== "ghost" && (
              <Button type="button" size="sm" data-er-open onClick={() => onOpenTable(details.schema, details.name)}>
                {translate("Open in editor")}
              </Button>
            )}
            <h4>{translate("Columns")}</h4>
            <ul className="er-columns">
              {details.columns.map((c) => (
                <li key={c.name}>
                  <b>{c.primaryKey ? "PK" : c.foreignKey ? "FK" : ""}</b> {c.name} <i>{c.dataType}</i>
                </li>
              ))}
            </ul>
            {outgoing.length > 0 && (
              <>
                <h4>{translate("References")}</h4>
                <ul className="er-links">
                  {outgoing.map((e) => (
                    <li key={e.id}>
                      <button type="button" onClick={() => focus(e.target)}>
                        {title(e.target)}
                      </button>
                      <span>{e.columns.map(([a, b]) => `${a} → ${b}`).join(", ")}</span>
                      {e.name && <code>{e.name}</code>}
                      {e.onDelete !== "NO ACTION" && <em>ON DELETE {e.onDelete}</em>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {incoming.length > 0 && (
              <>
                <h4>{translate("Referenced by")}</h4>
                <ul className="er-links">
                  {incoming.map((e) => (
                    <li key={e.id}>
                      <button type="button" onClick={() => focus(e.source)}>
                        {title(e.source)}
                      </button>
                      <span>{e.columns.map(([a, b]) => `${a} → ${b}`).join(", ")}</span>
                      {e.name && <code>{e.name}</code>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </aside>
        )}
      </div>
    </dialog>
  );
}

export default function ErDiagramPanel(props: ErDiagramPanelProps) {
  return (
    <ReactFlowProvider>
      <Diagram {...props} />
    </ReactFlowProvider>
  );
}
