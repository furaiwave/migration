import type { Engine } from "@/api/migration.types";
import type { DumpSchema } from "./sqlDump";

export interface StructureObject {
  schema: string;
  name: string;
  path?: readonly string[];
  kind: "table" | "view" | "collection" | "keys";
  columns: {
    name: string;
    dataType: string;
    nullable?: boolean;
    primary?: boolean;
    ordinal: number;
  }[];
}
export interface StructureReport {
  engine: Engine | "sqlite";
  database: string;
  objects: StructureObject[];
  truncated: boolean;
  elapsedMs: number;
}
export interface SchemaTreeNode {
  id: string;
  name: string;
  kind: "database" | "schema" | "column" | StructureObject["kind"];
  dataType?: string;
  nullable?: boolean;
  primary?: boolean;
  object?: StructureObject;
  children: SchemaTreeNode[];
}
export interface VisibleSchemaNode {
  node: SchemaTreeNode;
  level: number;
  parentId?: string;
  position: number;
  siblings: number;
}

export function objectPath(object: StructureObject): readonly string[] {
  return (
    object.path ??
    (object.schema ? [object.schema, object.name] : [object.name])
  );
}

export function structureFromDump(
  dump: DumpSchema,
  fileName: string,
): StructureReport {
  return {
    engine: dump.dialect,
    database: fileName,
    elapsedMs: 0,
    truncated: false,
    objects: dump.tables.map(({ path, columns }) => ({
      schema: path.slice(0, -1).join("."),
      name: path.at(-1) ?? "",
      path,
      kind: "table",
      columns: columns.map((column, ordinal) => ({
        name: column.name,
        dataType: column.type,
        primary: column.primary,
        ordinal,
      })),
    })),
  };
}

export function createSchemaTree(report: StructureReport): SchemaTreeNode {
  const root: SchemaTreeNode = {
    id: JSON.stringify(["database", report.database]),
    name: report.database,
    kind: "database",
    children: [],
  };
  const schemas = new Map<string, SchemaTreeNode>();
  const objects = [...report.objects].sort(
    (a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name),
  );
  for (const object of objects) {
    const path = objectPath(object);
    let parent = root;
    // MySQL's selected database is its schema; MongoDB and Redis have no SQL schema level.
    if (
      report.engine === "postgres" ||
      report.engine === "mssql" ||
      report.engine === "sqlite" ||
      (report.engine === "mysql" &&
        (object.path || (object.schema && object.schema !== report.database)))
    ) {
      const schemaId = JSON.stringify(["schema", ...path.slice(0, -1)]);
      let schema = schemas.get(schemaId);
      if (!schema) {
        schema = {
          id: schemaId,
          name: object.schema,
          kind: "schema",
          children: [],
        };
        schemas.set(schemaId, schema);
        root.children.push(schema);
      }
      parent = schema;
    }
    parent.children.push({
      id: JSON.stringify(["object", ...path]),
      name: object.name,
      kind: object.kind,
      object,
      children: [...object.columns]
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((column) => ({
          id: JSON.stringify(["column", path, column.name, column.ordinal]),
          name: column.name,
          kind: "column",
          dataType: column.dataType,
          nullable: column.nullable,
          primary: column.primary,
          object,
          children: [],
        })),
    });
  }
  return root;
}

export function filterSchemaTree(
  root: SchemaTreeNode,
  query: string,
): SchemaTreeNode | null {
  const term = query.trim().toLowerCase();
  const filter = (node: SchemaTreeNode): SchemaTreeNode | null => {
    if (
      !term ||
      node.name.toLowerCase().includes(term) ||
      node.dataType?.toLowerCase().includes(term)
    )
      return node;
    const children = node.children
      .map(filter)
      .filter((child): child is SchemaTreeNode => child !== null);
    return children.length ? { ...node, children } : null;
  };
  return filter(root);
}

export function visibleSchemaNodes(
  root: SchemaTreeNode | null,
  isExpanded: (id: string) => boolean,
): VisibleSchemaNode[] {
  if (!root) return [];
  const rows: VisibleSchemaNode[] = [];
  const visit = (
    node: SchemaTreeNode,
    level: number,
    position: number,
    siblings: number,
    parentId?: string,
  ) => {
    rows.push({ node, level, parentId, position, siblings });
    if (isExpanded(node.id))
      node.children.forEach((child, index) =>
        visit(child, level + 1, index + 1, node.children.length, node.id),
      );
  };
  visit(root, 1, 1, 1);
  return rows;
}

export function schemaBranchIds(root: SchemaTreeNode): string[] {
  return root.children.length
    ? [root.id, ...root.children.flatMap(schemaBranchIds)]
    : [];
}
