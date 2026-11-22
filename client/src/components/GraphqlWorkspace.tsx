import { useEffect, useRef } from "react";
import { Check, Copy, Download, Loader2, Play, Square } from "lucide-react";
import { apiRequest, ApiError } from "@/client/client";
import type { GraphqlResponse } from "@/api/graphql.types";
import { translate, useLanguage } from "@/i18n";
import { useSessionState } from "@/state/hooks";
import {
  formatGraphql,
  graphqlExamples,
  graphqlRequest,
} from "@/lib/graphqlWorkspace";
import { errorMessage } from "@/lib/errors";
import { Button } from "./ui/button";
interface LastResponse {
  body: GraphqlResponse;
  httpStatus: number;
  elapsedMs: number;
  receivedAt: string;
}
interface RequestState {
  phase: "idle" | "running" | "done" | "error" | "cancelled";
  response?: LastResponse;
  error?: string;
}
export default function GraphqlWorkspace() {
  useLanguage();
  const [document, setDocument] = useSessionState<string>(
    "graphql.document",
    graphqlExamples[0].document,
  );
  const [variables, setVariables] = useSessionState("graphql.variables", "{}");
  const [operationName, setOperationName] = useSessionState<string>(
    "graphql.operationName",
    graphqlExamples[0].operationName,
  );
  const [example, setExample] = useSessionState<string>(
    "graphql.example",
    "schema",
  );
  const [view, setView] = useSessionState<"response" | "schema">(
    "graphql.view",
    "response",
  );
  const [schema, setSchema] = useSessionState("graphql.schema", "");
  const [last, setLast] = useSessionState<LastResponse | null>(
    "graphql.lastResponse",
    null,
  );
  const [request, setRequest] = useSessionState<RequestState>(
    "runtime.graphql.request",
    { phase: "idle" },
  );
  const [schemaBusy, setSchemaBusy] = useSessionState(
    "runtime.graphql.schemaBusy",
    false,
  );
  const [schemaError, setSchemaError] = useSessionState(
    "runtime.graphql.schemaError",
    "",
  );
  const [copied, setCopied] = useSessionState("runtime.graphql.copied", false);
  const running = request.phase === "running";
  const pending = useRef<AbortController | null>(null);
  const schemaRequest = useRef<AbortController | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(
    () => () => {
      pending.current?.abort();
      schemaRequest.current?.abort();
      clearTimeout(copiedTimer.current);
    },
    [],
  );
  const send = async () => {
    if (pending.current) return;
    let body;
    try {
      body = graphqlRequest(document, variables, operationName);
    } catch (error) {
      setRequest({ phase: "error", error: errorMessage(error) });
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    const started = performance.now();
    setRequest({ phase: "running" });
    setView("response");
    setCopied(false);
    try {
      const result = await apiRequest("POST /dbf/graphql", {
        body,
        signal: controller.signal,
      });
      if (pending.current !== controller) return;
      if (
        !result ||
        typeof result !== "object" ||
        (!Object.hasOwn(result, "data") && !Array.isArray(result.errors))
      )
        throw new Error("Unexpected GraphQL response.");
      const response = {
        body: result,
        httpStatus: 200,
        elapsedMs: Math.round(performance.now() - started),
        receivedAt: new Date().toISOString(),
      };
      setRequest({ phase: result.errors?.length ? "error" : "done", response });
      if (!result.errors?.length) setLast(response);
    } catch (error) {
      if (pending.current !== controller) return;
      if (controller.signal.aborted) {
        setRequest({ phase: "cancelled" });
        return;
      }
      const response =
        error instanceof ApiError
          ? {
              body: error.body as GraphqlResponse,
              httpStatus: error.status,
              elapsedMs: Math.round(performance.now() - started),
              receivedAt: new Date().toISOString(),
            }
          : undefined;
      setRequest({
        phase: "error",
        response,
        error: response ? undefined : errorMessage(error),
      });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  };
  const stop = () => {
    const controller = pending.current;
    pending.current = null;
    controller?.abort();
    setRequest({ phase: "cancelled" });
  };
  const loadSchema = async () => {
    if (schemaRequest.current) return;
    const controller = new AbortController();
    schemaRequest.current = controller;
    setSchemaBusy(true);
    setSchemaError("");
    try {
      const text = await apiRequest("GET /dbf/graphql/schema", {
        signal: controller.signal,
      });
      if (schemaRequest.current === controller) {
        formatGraphql(text);
        setSchema(text);
        setView("schema");
      }
    } catch (error) {
      if (schemaRequest.current === controller && !controller.signal.aborted)
        setSchemaError(errorMessage(error));
    } finally {
      if (schemaRequest.current === controller) {
        schemaRequest.current = null;
        setSchemaBusy(false);
      }
    }
  };
  const insertExample = () => {
    const selected = graphqlExamples.find((item) => item.id === example);
    if (!selected) return;
    setDocument(selected.document);
    setVariables(JSON.stringify(selected.variables, null, 2));
    setOperationName(selected.operationName);
    setRequest({ phase: "idle" });
  };
  const format = () => {
    try {
      const body = graphqlRequest(document, variables, operationName);
      setDocument(formatGraphql(document));
      setVariables(JSON.stringify(body.variables, null, 2));
    } catch (error) {
      setRequest({ phase: "error", error: errorMessage(error) });
    }
  };
  const response = request.response ?? last;
  const output =
    view === "schema"
      ? schema
      : response
        ? JSON.stringify(response.body, null, 2)
        : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(output);
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setRequest((current) => ({
        ...current,
        error: translate("Could not copy the response."),
      }));
    }
  };
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([output], {
        type: view === "schema" ? "application/graphql" : "application/json",
      }),
    );
    const anchor = globalThis.document.createElement("a");
    anchor.href = url;
    anchor.download =
      view === "schema" ? "database-api.graphql" : "graphql-response.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  return (
    <section className="graphql-workspace" id="graphql-workspace">
      <header className="workspace-intro">
        <div>
          <h2>GraphQL</h2>
          <p className="workspace-description">
            {translate(
              "Query the database API, inspect its schema and manage migration jobs.",
            )}
          </p>
        </div>
        <span className="workspace-section-tag">POST /dbf/graphql</span>
      </header>
      <p className="text-xs text-muted-foreground">
        {translate("Connection passwords are kept only in memory.")}
      </p>
      <div className="graphql-examples">
        <label>
          {translate("Example request")}
          <select
            aria-label={translate("Example request")}
            value={example}
            onChange={(event) => setExample(event.target.value)}
            disabled={running}
          >
            {graphqlExamples.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}
              </option>
            ))}
          </select>
        </label>
        <Button variant="outline" onClick={insertExample} disabled={running}>
          {translate("Insert example")}
        </Button>
        <Button
          variant="outline"
          onClick={() => void loadSchema()}
          disabled={schemaBusy}
        >
          {schemaBusy && <Loader2 className="animate-spin" />}
          {translate("Load schema")}
        </Button>
      </div>
      <div className="graphql-grid">
        <form
          className="graphql-editor workspace-card"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void send();
            }
          }}
        >
          <div className="graphql-toolbar">
            <label>
              {translate("Operation name")}
              <input
                aria-label={translate("Operation name")}
                value={operationName}
                onChange={(event) => setOperationName(event.target.value)}
                disabled={running}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <Button
              type="button"
              variant="outline"
              onClick={format}
              disabled={running}
            >
              {translate("Format")}
            </Button>
          </div>
          <label className="graphql-code-field">
            {translate("Query")}
            <textarea
              aria-label={translate("Query")}
              id="graphql-document"
              value={document}
              onChange={(event) => setDocument(event.target.value)}
              disabled={running}
              spellCheck={false}
              rows={14}
            />
          </label>
          <label className="graphql-code-field">
            {translate("Variables (JSON)")}
            <textarea
              aria-label={translate("Variables (JSON)")}
              id="graphql-variables"
              value={variables}
              onChange={(event) => setVariables(event.target.value)}
              disabled={running}
              spellCheck={false}
              rows={9}
            />
          </label>
          <div className="graphql-actions">
            <span className="text-xs text-muted-foreground">
              Ctrl / ⌘ + Enter
            </span>
            {running ? (
              <Button type="button" variant="outline" onClick={stop}>
                <Square />
                {translate("Stop")}
              </Button>
            ) : (
              <Button type="submit">
                <Play />
                {translate("Send request")}
              </Button>
            )}
          </div>
        </form>
        <section
          className="graphql-output workspace-card"
          aria-label={translate("GraphQL response")}
        >
          <div className="graphql-output-heading">
            <div role="tablist" aria-label="GraphQL">
              <button
                type="button"
                role="tab"
                id="graphql-response-tab"
                aria-selected={view === "response"}
                aria-controls="graphql-response-panel"
                onClick={() => {
                  setView("response");
                  setCopied(false);
                }}
              >
                {translate("Response")}
              </button>
              <button
                type="button"
                role="tab"
                id="graphql-schema-tab"
                aria-selected={view === "schema"}
                aria-controls="graphql-response-panel"
                onClick={() => {
                  setView("schema");
                  setCopied(false);
                }}
              >
                {translate("Schema")}
              </button>
            </div>
            <div className="flex gap-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => void copy()}
                disabled={!output}
                aria-label={translate("Copy")}
              >
                {copied ? <Check /> : <Copy />}
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={download}
                disabled={!output}
                aria-label={translate("Download")}
              >
                <Download />
              </Button>
            </div>
          </div>
          {running && (
            <p role="status" className="graphql-request-state">
              <Loader2 className="size-3 animate-spin" />
              {translate("Checking…")}
            </p>
          )}
          {request.phase === "cancelled" && (
            <p role="status" className="graphql-request-state">
              {translate("Request stopped")}
            </p>
          )}
          {request.error && (
            <p role="alert" className="graphql-error">
              {request.error}
            </p>
          )}
          {schemaError && (
            <p role="alert" className="graphql-error">
              {schemaError}
            </p>
          )}
          {response && view === "response" && (
            <p className="graphql-response-meta">
              {translate("Last response")} · HTTP {response.httpStatus} ·{" "}
              {response.elapsedMs} ms
            </p>
          )}
          <div
            role="tabpanel"
            id="graphql-response-panel"
            aria-labelledby={
              view === "schema" ? "graphql-schema-tab" : "graphql-response-tab"
            }
            tabIndex={0}
          >
            <pre
              aria-label={
                view === "schema"
                  ? translate("GraphQL schema")
                  : translate("GraphQL response")
              }
            >
              {output || translate("No response yet.")}
            </pre>
          </div>
        </section>
      </div>
      <p className="text-xs text-muted-foreground">
        {translate(
          "Stop cancels this request. Use cancelMigration to stop a migration job.",
        )}
      </p>
    </section>
  );
}
