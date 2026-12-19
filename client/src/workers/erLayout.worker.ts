// Lays out the ER diagram off the main thread: hundreds of tables take ELK a moment, and the page
// must keep responding meanwhile.
import ELK from "elkjs/lib/elk.bundled.js";

export interface LayoutRequest {
  id: number;
  nodes: { id: string; width: number; height: number }[];
  edges: { id: string; source: string; target: string }[];
}
export type LayoutReply =
  | { id: number; positions: Record<string, { x: number; y: number }> }
  | { id: number; error: string };

const elk = new ELK();
const scope = self as unknown as {
  onmessage: ((event: MessageEvent<LayoutRequest>) => void) | null;
  postMessage(message: LayoutReply): void;
};

scope.onmessage = (event) => {
  const { id, nodes, edges } = event.data;
  const known = new Set(nodes.map((n) => n.id));
  elk
    .layout({
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "RIGHT",
        "elk.layered.spacing.nodeNodeBetweenLayers": "90",
        "elk.spacing.nodeNode": "40",
        "elk.spacing.componentComponent": "70",
        "elk.separateConnectedComponents": "true",
        "elk.aspectRatio": "1.6",
        "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
        // A layer holds at most this many tables, so a wide tree of references becomes a
        // landscape picture instead of one endless column (about 1.6 : 1 for typical tables).
        "elk.layered.layering.strategy": "COFFMAN_GRAHAM",
        // ...and a drawing still too long is wrapped into rows.
        "elk.layered.wrapping.strategy": "MULTI_EDGE",
        "elk.layered.layering.coffmanGraham.layerBound": String(Math.max(4, Math.round(1.26 * Math.sqrt(nodes.length)))),
      },
      children: nodes.map((n) => ({ id: n.id, width: n.width, height: n.height })),
      // Self-references say nothing about where a table goes.
      edges: edges
        .filter((e) => e.source !== e.target && known.has(e.source) && known.has(e.target))
        .map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] })),
    })
    .then((graph) => {
      const positions: Record<string, { x: number; y: number }> = {};
      for (const child of graph.children ?? []) positions[child.id] = { x: child.x ?? 0, y: child.y ?? 0 };
      scope.postMessage({ id, positions });
    })
    .catch((error: unknown) => scope.postMessage({ id, error: String(error) }));
};
