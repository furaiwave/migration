import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import {
  sql,
  PostgreSQL,
  MySQL,
  MSSQL,
  SQLite,
  type SQLNamespace,
} from "@codemirror/lang-sql";
import type { SqlDialect } from "@/api/sql-editor.types";
import { objectPath, type StructureReport } from "@/lib/schemaTree";

export interface SqlCodeHandle {
  getSql(): string;
  focus(): void;
  insert(text: string): void;
}
interface Props {
  tabId: string;
  code: string;
  tabIds: string;
  engine: SqlDialect;
  schema: StructureReport | null;
  onChange(id: string, sql: string): void;
  onRun(sql: string): void;
}
const highlighting = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--primary)" },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--editor-string)",
  },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--editor-number)" },
  { tag: tags.comment, color: "var(--muted-foreground)", fontStyle: "italic" },
  { tag: tags.operator, color: "var(--foreground)" },
]);
function language(engine: SqlDialect, report: StructureReport | null) {
  type Namespace = Record<string, SQLNamespace>;
  const branch = () => Object.create(null) as Namespace;
  const names = branch();
  // CodeMirror treats unescaped dots in schema keys as namespace separators.
  const schemaKey = (name: string) => name.replaceAll(".", "\\.");
  const branches = (parts: readonly string[]) => {
    let node = names;
    for (const name of parts)
      node = (node[schemaKey(name)] ??= branch()) as Namespace;
    return node;
  };
  const objects = report?.objects ?? [];
  // Build schema branches first so a same-named table cannot shadow one.
  for (const object of objects) branches(objectPath(object).slice(0, -1));
  for (const object of objects) {
    const namespace = branches(objectPath(object).slice(0, -1));
    const columns = object.columns.map((column) => column.name);
    namespace[schemaKey(object.name)] ??= columns;
    names[schemaKey(object.name)] ??= columns;
  }
  const dialects = {
    postgres: PostgreSQL,
    mysql: MySQL,
    mssql: MSSQL,
    sqlite: SQLite,
  };
  return sql({
    dialect: dialects[engine],
    schema: names,
    defaultSchema:
      engine === "postgres"
        ? "public"
        : engine === "mssql"
          ? "dbo"
          : engine === "sqlite"
            ? "main"
            : report?.database,
    upperCaseKeywords: true,
  });
}
export const SqlCodeEditor = forwardRef<SqlCodeHandle, Props>(
  function SqlCodeEditor(props, ref) {
    const host = useRef<HTMLDivElement>(null);
    const view = useRef<EditorView | null>(null);
    const sqlLanguage = useMemo(
      () => language(props.engine, props.schema),
      [props.engine, props.schema],
    );
    const latest = useRef({ ...props, sqlLanguage });
    const current = useRef(props.tabId);
    const createState = useRef<((text: string) => EditorState) | null>(null);
    const cache = useRef(new Map<string, EditorState>());
    const compartment = useRef(new Compartment());
    useLayoutEffect(() => {
      latest.current = { ...props, sqlLanguage };
    });
    useImperativeHandle(
      ref,
      () => ({
        getSql: () => {
          const state = view.current?.state;
          if (!state) return "";
          const selected = state.selection.main;
          return selected.empty
            ? state.doc.toString()
            : state.sliceDoc(selected.from, selected.to);
        },
        focus: () => view.current?.focus(),
        insert: (text) => {
          const editor = view.current;
          if (!editor) return;
          editor.dispatch(editor.state.replaceSelection(text));
          editor.focus();
        },
      }),
      [],
    );
    useEffect(() => {
      if (!host.current) return;
      const getState = (text: string) =>
        EditorState.create({
          doc: text,
          extensions: [
            basicSetup,
            compartment.current.of(latest.current.sqlLanguage),
            syntaxHighlighting(highlighting),
            EditorView.contentAttributes.of({
              "aria-label": "SQL editor",
              spellcheck: "false",
            }),
            Prec.highest(
              keymap.of([
                {
                  key: "Mod-Enter",
                  run: (editor) => {
                    const selection = editor.state.selection.main;
                    latest.current.onRun(
                      selection.empty
                        ? editor.state.doc.toString()
                        : editor.state.sliceDoc(selection.from, selection.to),
                    );
                    return true;
                  },
                },
              ]),
            ),
            EditorView.updateListener.of((update) => {
              if (update.docChanged)
                latest.current.onChange(
                  current.current,
                  update.state.doc.toString(),
                );
            }),
          ],
        });
      const states = cache.current;
      createState.current = getState;
      const editor = new EditorView({
        state: getState(latest.current.code),
        parent: host.current,
      });
      view.current = editor;
      cache.current.set(latest.current.tabId, editor.state);
      return () => {
        editor.destroy();
        view.current = null;
        states.clear();
        createState.current = null;
      };
    }, []);
    useEffect(() => {
      const editor = view.current;
      if (!editor) return;
      const valid = new Set(props.tabIds.split("|"));
      if (current.current !== props.tabId) {
        if (valid.has(current.current))
          cache.current.set(current.current, editor.state);
        current.current = props.tabId;
        const saved = cache.current.get(props.tabId);
        if (saved) editor.setState(saved);
        else {
          const state = createState.current?.(props.code);
          if (state) editor.setState(state);
        }
        editor.focus();
      }
      // EditorState owns the live document. Parent snapshots must not overwrite newer keystrokes or selections.
      for (const id of cache.current.keys())
        if (!valid.has(id)) cache.current.delete(id);
    }, [props.tabId, props.code, props.tabIds, props.engine, props.schema]);
    useEffect(() => {
      view.current?.dispatch({
        effects: compartment.current.reconfigure(sqlLanguage),
      });
    }, [sqlLanguage, props.tabId]);
    return <div ref={host} className="sql-code-editor" />;
  },
);
