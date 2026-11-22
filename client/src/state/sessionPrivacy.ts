import { Kind, parse, print, visit } from "graphql";
import type { WorkspaceData } from "./workspaceStore";
const secret =
  /password|passwd|authorization|access.?token|refresh.?token|api.?key|client.?secret/i;
export function publicUri(value: string): string {
  const original = value;
  value = value.trim();
  const match =
    /^((?:mongodb(?:\+srv)?|rediss?):\/\/)([^/?#]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i.exec(
      value,
    );
  if (!match) return original;
  const authority = match[2].slice(match[2].lastIndexOf("@") + 1);
  const allowed = new Set([
    "tls",
    "ssl",
    "replicaset",
    "authsource",
    "directconnection",
    "retrywrites",
    "readpreference",
    "authmechanism",
  ]);
  const parameters = new URLSearchParams();
  for (const [key, item] of new URLSearchParams(match[4] ?? ""))
    if (allowed.has(key.toLowerCase())) parameters.append(key, item);
  const query = parameters.toString();
  return match[1] + authority + match[3] + (query ? "?" + query : "");
}
function clean(value: unknown, omitReports = false): unknown {
  if (typeof value === "string") return publicUri(value);
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  if (Array.isArray(value))
    return value.map((item) => clean(item, omitReports));
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        omitReports && key === "report"
          ? []
          : [[key, secret.test(key) ? "" : clean(item, omitReports)]],
      ),
    );
  return undefined;
}
function sensitiveVariables(document: string): Set<string> {
  const variables = new Set<string>();
  visit(parse(document), {
    ObjectField(node) {
      if (secret.test(node.name.value) && node.value.kind === Kind.VARIABLE)
        variables.add(node.value.name.value);
    },
    VariableDefinition(node) {
      if (secret.test(node.variable.name.value)) variables.add(node.variable.name.value);
    },
  });
  return variables;
}
export function publicGraphql(document: string): string {
  if (
    !secret.test(document) &&
    !/(?:mongodb(?:\+srv)?|rediss?):\/\//i.test(document)
  )
    return document;
  try {
    let changed = false;
    const variables = sensitiveVariables(document);
    const ast = visit(parse(document), {
      VariableDefinition(node) {
        if (variables.has(node.variable.name.value) && node.defaultValue) {
          changed = true;
          return { ...node, defaultValue: { kind: Kind.STRING, value: "" } };
        }
      },
      ObjectField(node) {
        if (secret.test(node.name.value) && node.value.kind !== Kind.VARIABLE) {
          changed = true;
          return { ...node, value: { kind: Kind.STRING, value: "" } };
        }
      },
      StringValue(node) {
        const value = publicUri(node.value);
        if (value !== node.value) {
          changed = true;
          return { ...node, value };
        }
      },
    });
    return changed ? print(ast) : document;
  } catch {
    return "";
  }
}
export function checkpointWorkspace(data: WorkspaceData): WorkspaceData {
  const drafts = Object.fromEntries(
    Object.entries(data.drafts).flatMap(([key, entry]) => {
      if (key.startsWith("runtime.")) return [];
      let value = entry.value;
      if (key === "graphql.document" && typeof value === "string")
        value = publicGraphql(value);
      else if (key === "graphql.variables" && typeof value === "string") {
        const raw = value;
        try {
          const parsed = clean(JSON.parse(value));
          const document = data.drafts["graphql.document"]?.value;
          if (typeof document === "string" && secret.test(document)) {
            const variables = sensitiveVariables(document);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
              for (const name of variables)
                if (Object.hasOwn(parsed, name))
                  (parsed as Record<string, unknown>)[name] = "";
          }
          value = JSON.stringify(parsed, null, 2);
        } catch {
          value =
            secret.test(raw) || raw.includes("://") ||
            secret.test(String(data.drafts["graphql.document"]?.value ?? ""))
              ? "{}"
              : raw;
        }
      } else value = clean(value, key === "editor.tabs");
      return [[key, { value }]];
    }),
  );
  return { drafts, files: data.files };
}
