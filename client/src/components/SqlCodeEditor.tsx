import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { basicSetup } from "codemirror";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  keymap,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
} from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { acceptCompletion } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import {
  sql,
  PostgreSQL,
  MySQL,
  MSSQL,
  SQLite,
} from "@codemirror/lang-sql";
import type { SqlDialect } from "@/api/sql-editor.types";
import { translate, useLanguage } from "@/i18n";
import type { StructureReport } from "@/lib/schemaTree";
import { statementAt, type SqlStatement } from "@/lib/sqlStatements";
import { assistExtensions, schemaNamespace } from "./sqlEditorAssist";

/** What a run submits: the text and where it starts in the document. */
export interface RunnableSql {
  sql: string;
  from: number;
}
export type EditorCommand = "run" | "script" | "explain" | "format";
export interface SqlCodeHandle {
  /** The selection, or the statement at the cursor when nothing is selected. */
  getRunnable(): RunnableSql;
  getScript(): string;
  focus(): void;
  insert(text: string): void;
  /** Formats the selection, or the whole script when nothing is selected. */
  format(): Promise<void>;
  /** Underlines the word at a document offset that an error points to; null clears it. */
  markError(offset: number | null): void;
}
interface Props {
  tabId: string;
  code: string;
  tabIds: string;
  engine: SqlDialect;
  schema: StructureReport | null;
  /** Hint shown in the status bar, left of the cursor position. */
  hint: string;
  onChange(id: string, sql: string): void;
  onCommand(command: EditorCommand): void;
}

const highlighting = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--editor-keyword)", fontWeight: "600" },
  { tag: [tags.typeName, tags.standard(tags.name)], color: "var(--editor-type)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--editor-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--editor-number)" },
  { tag: tags.comment, color: "var(--muted-foreground)", fontStyle: "italic" },
  { tag: [tags.special(tags.name), tags.quote], color: "var(--editor-identifier)" },
  { tag: tags.operator, color: "var(--foreground)" },
  { tag: tags.punctuation, color: "var(--muted-foreground)" },
]);

function language(engine: SqlDialect, report: StructureReport | null): Extension {
  const dialects = { postgres: PostgreSQL, mysql: MySQL, mssql: MSSQL, sqlite: SQLite };
  const support = sql({
    dialect: dialects[engine],
    schema: schemaNamespace(engine, report),
    defaultSchema:
      engine === "postgres" ? "public" : engine === "mssql" ? "dbo" : engine === "sqlite" ? "main" : report?.database,
    upperCaseKeywords: true,
  });
  return [support, assistExtensions(engine, dialects[engine], report, (value) => support.language.data.of(value))];
}

/** The statement under the cursor, shaded the way database IDEs show what Ctrl+Enter runs. */
function currentStatement(engine: () => SqlDialect): Extension {
  const mark = Decoration.mark({ class: "cm-current-statement" });
  const LIMIT = 200_000; // Splitting is linear; very large scripts skip the shading.
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.focusChanged) this.decorations = this.build(update.view);
      }
      build(view: EditorView): DecorationSet {
        const { state } = view;
        const selection = state.selection.main;
        if (!selection.empty || state.doc.length > LIMIT || !view.hasFocus) return Decoration.none;
        const text = state.doc.toString();
        const statement: SqlStatement | null = statementAt(text, engine(), selection.head);
        // A lone statement needs no outline: everything runs anyway.
        if (!statement || (statement.from === 0 && text.slice(statement.to).trim().replace(/^;/, "").trim() === "")) return Decoration.none;
        return Decoration.set([mark.range(statement.from, statement.to)]);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

const setError = StateEffect.define<{ from: number; to: number } | null>();
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) value = Decoration.none;
    for (const effect of transaction.effects)
      if (effect.is(setError))
        value = effect.value
          ? Decoration.set([Decoration.mark({ class: "cm-sql-error" }).range(effect.value.from, effect.value.to)])
          : Decoration.none;
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const FORMATTER_LANGUAGE = { postgres: "postgresql", mysql: "mysql", mssql: "transactsql", sqlite: "sqlite" } as const;

export const SqlCodeEditor = forwardRef<SqlCodeHandle, Props>(function SqlCodeEditor(props, ref) {
  useLanguage();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const sqlLanguage = useMemo(() => language(props.engine, props.schema), [props.engine, props.schema]);
  const latest = useRef({ ...props, sqlLanguage });
  const current = useRef(props.tabId);
  const createState = useRef<((text: string) => EditorState) | null>(null);
  const cache = useRef(new Map<string, EditorState>());
  const compartment = useRef(new Compartment());
  const [cursor, setCursor] = useState({ line: 1, column: 1, selected: 0 });
  useLayoutEffect(() => {
    latest.current = { ...props, sqlLanguage };
  });
  const runnable = (state: EditorState): RunnableSql => {
    const selected = state.selection.main;
    if (!selected.empty) return { sql: state.sliceDoc(selected.from, selected.to), from: selected.from };
    const text = state.doc.toString();
    const statement = statementAt(text, latest.current.engine, selected.head);
    if (!statement) return { sql: text, from: 0 };
    // Keep the semicolon: some engines and dumps expect it.
    const end = text[statement.to] === ";" ? statement.to + 1 : statement.to;
    return { sql: text.slice(statement.from, end), from: statement.from };
  };
  useImperativeHandle(
    ref,
    () => ({
      getRunnable: () => (view.current ? runnable(view.current.state) : { sql: "", from: 0 }),
      getScript: () => view.current?.state.doc.toString() ?? "",
      focus: () => view.current?.focus(),
      insert: (text) => {
        const editor = view.current;
        if (!editor) return;
        editor.dispatch(editor.state.replaceSelection(text));
        editor.focus();
      },
      format: async () => {
        const editor = view.current;
        if (!editor) return;
        const { format } = await import("sql-formatter");
        const { from, to, empty } = editor.state.selection.main;
        const [start, end] = empty ? [0, editor.state.doc.length] : [from, to];
        const text = editor.state.sliceDoc(start, end);
        const formatted = format(text, {
          language: FORMATTER_LANGUAGE[latest.current.engine],
          keywordCase: "upper",
          tabWidth: 2,
          linesBetweenQueries: 1,
        });
        if (formatted === text) return;
        editor.dispatch({
          changes: { from: start, to: end, insert: formatted },
          selection: empty ? undefined : { anchor: start, head: start + formatted.length },
          scrollIntoView: true,
        });
        editor.focus();
      },
      markError: (offset) => {
        const editor = view.current;
        if (!editor) return;
        if (offset === null || offset < 0 || offset > editor.state.doc.length) {
          editor.dispatch({ effects: setError.of(null) });
          return;
        }
        const word = editor.state.wordAt(offset) ?? editor.state.wordAt(Math.max(0, offset - 1));
        const from = word?.from ?? offset;
        const to = word?.to ?? Math.min(editor.state.doc.length, offset + 1);
        editor.dispatch({ effects: setError.of(to > from ? { from, to } : null), selection: { anchor: from }, scrollIntoView: true });
      },
    }),
    [],
  );
  useEffect(() => {
    if (!host.current) return;
    const command = (name: EditorCommand) => () => {
      latest.current.onCommand(name);
      return true;
    };
    const getState = (text: string) =>
      EditorState.create({
        doc: text,
        extensions: [
          basicSetup,
          compartment.current.of(latest.current.sqlLanguage),
          syntaxHighlighting(highlighting),
          errorField,
          currentStatement(() => latest.current.engine),
          EditorView.contentAttributes.of({ "aria-label": "SQL editor", spellcheck: "false" }),
          Prec.highest(
            keymap.of([
              { key: "Mod-Enter", run: command("run") },
              { key: "Shift-Mod-Enter", run: command("script") },
              { key: "Shift-Alt-f", run: command("format") },
              { key: "Mod-Alt-e", run: command("explain") },
              // Tab takes the highlighted suggestion, as in database IDEs; otherwise it keeps its usual role.
              { key: "Tab", run: acceptCompletion },
            ]),
          ),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(current.current, update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              const { head, from, to } = update.state.selection.main;
              const line = update.state.doc.lineAt(head);
              setCursor({ line: line.number, column: head - line.from + 1, selected: to - from });
            }
          }),
        ],
      });
    const states = cache.current;
    createState.current = getState;
    const editor = new EditorView({ state: getState(latest.current.code), parent: host.current });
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
      if (valid.has(current.current)) cache.current.set(current.current, editor.state);
      current.current = props.tabId;
      const saved = cache.current.get(props.tabId);
      const next = saved ?? createState.current?.(props.code);
      if (next) {
        editor.setState(next);
        // A cached state may predate a schema or engine change.
        editor.dispatch({ effects: compartment.current.reconfigure(latest.current.sqlLanguage) });
        const { head } = next.selection.main;
        const line = next.doc.lineAt(head);
        setCursor({ line: line.number, column: head - line.from + 1, selected: next.selection.main.to - next.selection.main.from });
      }
      editor.focus();
    }
    // EditorState owns the live document. Parent snapshots must not overwrite newer keystrokes or selections.
    for (const id of cache.current.keys()) if (!valid.has(id)) cache.current.delete(id);
  }, [props.tabId, props.code, props.tabIds]);
  useEffect(() => {
    view.current?.dispatch({ effects: compartment.current.reconfigure(sqlLanguage) });
  }, [sqlLanguage]);
  return (
    <>
      <div ref={host} className="sql-code-editor" />
      <div className="sql-editor-footnote sql-status-bar">
        <span>{props.hint}</span>
        <span className="sql-status-position">
          {translate("Ln {0}, Col {1}", [cursor.line, cursor.column])}
          {cursor.selected > 0 && " · " + translate("{0} selected", [cursor.selected])}
        </span>
      </div>
    </>
  );
});
