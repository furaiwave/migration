// Typing help for the SQL editor: schema completion with types, snippets,
// function completion, argument hints while typing and hover details.
import {
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { StateField, type EditorState, type Extension } from "@codemirror/state";
import { hoverTooltip, showTooltip, type Tooltip } from "@codemirror/view";
import type { SQLDialect, SQLNamespace } from "@codemirror/lang-sql";
import { translate } from "@/i18n";
import { objectPath, type StructureObject, type StructureReport } from "@/lib/schemaTree";
import {
  argumentSlot,
  callAt,
  functionsFor,
  signatureParts,
  snippetPreview,
  snippetsFor,
  type AssistDialect,
  type SqlFunction,
} from "@/lib/sqlAssist";

type Namespace = Record<string, SQLNamespace>;
const QUOTES: Record<AssistDialect, [string, string]> = {
  postgres: ['"', '"'],
  sqlite: ['"', '"'],
  mysql: ["`", "`"],
  mssql: ["[", "]"],
};

function quoted(dialect: AssistDialect, name: string): string | undefined {
  // PostgreSQL folds unquoted names to lower case; the others compare them case-insensitively.
  const plain = dialect === "postgres" ? /^[a-z_][a-z_\d$]*$/ : /^[a-z_][a-z_\d$]*$/i;
  if (plain.test(name)) return undefined;
  const [open, close] = QUOTES[dialect];
  return open + name.replaceAll(close, close + close) + close;
}

function columnCompletion(dialect: AssistDialect, column: StructureObject["columns"][number]): Completion {
  const flags = [column.primary ? "PK" : "", column.nullable === false ? "NOT NULL" : ""].filter(Boolean).join(" ");
  return {
    label: column.name,
    type: "property",
    detail: column.dataType + (flags ? " · " + flags : ""),
    apply: quoted(dialect, column.name),
    boost: 1,
  };
}

/** Schema → table → columns, with the column types shown in the completion list. */
export function schemaNamespace(dialect: AssistDialect, report: StructureReport | null): Namespace {
  const branch = () => Object.create(null) as Namespace;
  const names = branch();
  // CodeMirror treats unescaped dots in schema keys as namespace separators.
  const key = (name: string) => name.replaceAll(".", "\\.");
  const branches = (parts: readonly string[]) => {
    let node = names;
    for (const name of parts) {
      const value = (node[key(name)] ??= branch()) as Namespace;
      node = value;
    }
    return node;
  };
  const objects = report?.objects ?? [];
  // Build schema branches first so a same-named table cannot shadow one.
  for (const object of objects) branches(objectPath(object).slice(0, -1));
  for (const object of objects) {
    const namespace = branches(objectPath(object).slice(0, -1));
    const entry: SQLNamespace = {
      self: {
        label: object.name,
        type: object.kind === "view" ? "interface" : "class",
        detail: translate(object.kind === "view" ? "View" : "Table") + " · " + object.columns.length,
        apply: quoted(dialect, object.name),
      },
      children: object.columns.map((column) => columnCompletion(dialect, column)),
    };
    namespace[key(object.name)] ??= entry;
    names[key(object.name)] ??= entry;
  }
  return names;
}

/** Skip strings, quoted names and comments: completion there only gets in the way. */
function inCodeAt(state: EditorState, pos: number): boolean {
  const node = syntaxTree(state).resolveInner(pos, -1);
  return !/String|Comment|QuotedIdentifier/.test(node.type.name);
}

function preview(body: string): () => Node {
  return () => {
    const box = document.createElement("div");
    box.className = "cm-snippet-info";
    const code = document.createElement("pre");
    code.textContent = snippetPreview(body);
    const hint = document.createElement("small");
    hint.textContent = translate("Tab moves to the next field, Esc leaves the snippet.");
    box.append(code, hint);
    return box;
  };
}

function snippetSource(dialect: AssistDialect): CompletionSource {
  const options = snippetsFor(dialect).map((snippet) =>
    snippetCompletion(snippet.body, {
      label: snippet.label,
      detail: translate(snippet.detail),
      type: "snippet",
      info: preview(snippet.body),
    }),
  );
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/\w+$/);
    if (!word && !context.explicit) return null;
    const from = word?.from ?? context.pos;
    // Not after "schema." and not inside literals.
    if (context.state.sliceDoc(Math.max(0, from - 1), from) === "." || !inCodeAt(context.state, context.pos)) return null;
    return { from, options, validFor: /^\w*$/ };
  };
}

function functionInfo(fn: SqlFunction, argument = -1): HTMLElement {
  const box = document.createElement("div");
  box.className = "cm-sql-signature";
  const code = document.createElement("code");
  const parts = signatureParts(fn);
  const slot = argument < 0 ? -1 : argumentSlot(fn, argument);
  code.append(parts.name + "(");
  parts.args.forEach((arg, index) => {
    if (index) code.append(", ");
    if (index === slot) {
      const current = document.createElement("b");
      current.textContent = arg;
      code.append(current);
    } else code.append(arg);
  });
  code.append(")");
  if (parts.returns) {
    const returns = document.createElement("span");
    returns.textContent = " → " + parts.returns;
    code.append(returns);
  }
  box.append(code);
  return box;
}

function functionSource(functions: Map<string, SqlFunction>, keywords: Set<string>): CompletionSource {
  const options: Completion[] = [];
  for (const fn of functions.values()) {
    // The dialect already completes these names as keywords; the argument hint still covers them.
    if (keywords.has(fn.name.toLowerCase())) continue;
    const parts = signatureParts(fn);
    const template = fn.args.length ? fn.name + "(${})" : fn.name + "()";
    options.push(
      snippetCompletion(template, {
        label: fn.name,
        type: "function",
        detail: "(" + parts.args.join(", ") + ")" + (parts.returns ? " → " + parts.returns : ""),
        info: () => functionInfo(fn),
        boost: -1,
      }),
    );
  }
  return (context: CompletionContext): CompletionResult | null => {
    const word = context.matchBefore(/\w+$/);
    if (!word && !context.explicit) return null;
    const from = word?.from ?? context.pos;
    if (context.state.sliceDoc(Math.max(0, from - 1), from) === "." || !inCodeAt(context.state, context.pos)) return null;
    return { from, options, validFor: /^\w*$/ };
  };
}

/** While the cursor is inside a call, a hint above it shows the arguments with the current one in bold. */
function argumentHints(dialect: AssistDialect, functions: Map<string, SqlFunction>): Extension {
  const WINDOW = 20_000;
  const compute = (state: EditorState): Tooltip | null => {
    const selection = state.selection.main;
    if (!selection.empty) return null;
    const head = selection.head;
    const start = Math.max(0, head - WINDOW);
    const text = state.sliceDoc(start, head);
    const call = callAt(text, text.length, dialect, WINDOW);
    if (!call) return null;
    const fn = functions.get(call.name.toUpperCase());
    if (!fn || !fn.args.length) return null;
    return {
      pos: head,
      above: true,
      strictSide: true,
      arrow: false,
      create: () => {
        const dom = functionInfo(fn, call.argument);
        dom.classList.add("is-hint");
        return { dom };
      },
    };
  };
  return StateField.define<Tooltip | null>({
    create: compute,
    update(value, transaction) {
      if (!transaction.docChanged && !transaction.selection) return value;
      return compute(transaction.state);
    },
    provide: (field) => showTooltip.from(field),
  });
}

/** Hovering a table shows its columns; hovering a known function shows its arguments. */
function hoverDetails(report: StructureReport | null, functions: Map<string, SqlFunction>): Extension {
  const tables = new Map<string, StructureObject[]>();
  for (const object of report?.objects ?? []) {
    const key = object.name.toLowerCase();
    tables.set(key, [...(tables.get(key) ?? []), object]);
  }
  return hoverTooltip(
    (view, pos) => {
      const word = view.state.wordAt(pos);
      if (!word || !inCodeAt(view.state, word.to)) return null;
      const name = view.state.sliceDoc(word.from, word.to);
      const fn = functions.get(name.toUpperCase());
      const after = view.state.sliceDoc(word.to, word.to + 40).trimStart();
      if (fn && after.startsWith("(")) return { pos: word.from, end: word.to, above: true, create: () => ({ dom: functionInfo(fn) }) };
      const found = tables.get(name.toLowerCase());
      if (!found?.length) return null;
      return {
        pos: word.from,
        end: word.to,
        above: true,
        create: () => {
          const box = document.createElement("div");
          box.className = "cm-sql-hover";
          for (const object of found.slice(0, 3)) {
            const title = document.createElement("strong");
            title.textContent = objectPath(object).join(".") + " · " + translate(object.kind === "view" ? "View" : "Table");
            const list = document.createElement("ul");
            for (const column of object.columns.slice(0, 14)) {
              const item = document.createElement("li");
              const label = document.createElement("span");
              label.textContent = column.name;
              const type = document.createElement("code");
              type.textContent = column.dataType + (column.primary ? " · PK" : "") + (column.nullable === false ? " · NOT NULL" : "");
              item.append(label, type);
              list.append(item);
            }
            box.append(title, list);
            if (object.columns.length > 14) {
              const more = document.createElement("small");
              more.textContent = translate("+{0} more columns", [object.columns.length - 14]);
              box.append(more);
            }
          }
          return { dom: box };
        },
      };
    },
    { hoverTime: 450 },
  );
}

/** Everything that depends on the dialect and the schema; reconfigured with the language. */
export function assistExtensions(dialect: AssistDialect, sqlDialect: SQLDialect, report: StructureReport | null, data: (value: Record<string, unknown>) => Extension): Extension {
  const functions = functionsFor(dialect);
  const keywords = new Set(((sqlDialect.spec.keywords ?? "") + " " + (sqlDialect.spec.builtin ?? "")).toLowerCase().split(/\s+/));
  return [
    data({ autocomplete: snippetSource(dialect) }),
    data({ autocomplete: functionSource(functions, keywords) }),
    argumentHints(dialect, functions),
    hoverDetails(report, functions),
  ];
}
