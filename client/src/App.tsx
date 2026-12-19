import { scopeCleared } from "@/state/workspaceStore";
import { useSessionState, useAppDispatch } from "@/state/hooks";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { SqlDumpPanel } from "@/components/SqlDumpPanel";
import { WorkspaceHome } from "@/components/WorkspaceHome";
import { AppSidebar } from "@/components/AppSidebar";
import { useWorkspaceNavigation } from "@/hooks/useWorkspaceNavigation";
import { useSqlDump } from "@/hooks/useSqlDump";
import type { SqlExplorerState } from "@/api/sql-editor.types";
import { DatabaseMigrationPanel } from "@/components/DatabaseMigrationPanel";
import { hasDatabaseMigrationJob } from "@/lib/databaseMigration";
import { WorkspaceOverview } from "@/components/WorkspaceOverview";
import { DatabaseDiscovery } from "@/components/DatabaseDiscovery";
import { ActivityConsole } from "@/components/ActivityConsole";
import { translate, useLanguage } from "@/i18n";
import { Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FileDropzone } from "@/components/FileDropzone";
import { FileTabs } from "@/components/FileTabs";
import { RelationshipsPanel } from "@/components/RelashionshipsPanel";
import { useParseFiles } from "@/hooks/useParseFiles";
import { useAddRelationship } from "@/hooks/useAddRelationship";
import type {
  ParseMultipleResult,
  DbfFilePreview,
  DbfRelationshipGraph,
  AddManualRelationshipInput,
} from "@/api/api.types";
import { ExportPanel } from "@/components/ExportPanel";
import { errorMessage } from "@/lib/errors";
import { apiRequest } from "@/client/client";
import { hasActiveImport, useHasActiveImport } from "@/lib/importActivity";
import { fileImportEngines } from "@/lib/fileImportJobs";
import { lastSession, rememberSession } from "@/lib/lastSession";
import { closeSessionOnExit } from "@/lib/privacy";

const DataToolsPanel = lazy(() => import("@/components/DataToolsPanel"));
const DbfEditorPanel = lazy(() => import("@/components/DbfEditorPanel"));
const GraphqlWorkspace = lazy(() => import("@/components/GraphqlWorkspace"));
const SqlWorkspace = lazy(() => import("@/components/SqlWorkspace"));

export default function App() {
  useLanguage();
  const dispatch = useAppDispatch();
  const importing = useHasActiveImport();
  const [migrating, setMigrating] = useSessionState(
    "runtime.migration.busy",
    () =>
      hasDatabaseMigrationJob() &&
      fileImportEngines(lastSession()).length === 0,
  );
  const parse = useParseFiles();
  const dump = useSqlDump();
  const [sqlExplorer, setSqlExplorer] = useSessionState<SqlExplorerState>("editor.explorer", {
    source: "database",
    panel: "schema",
  });
  const navigationLocked = migrating || importing || parse.isPending;
  const {
    page,
    databaseMode,
    databaseOpened,
    editorOpened,
    dumpOpened,
    graphqlOpened,
    toolsOpened,
    dbfOpened,
    navigate,
    revealDatabaseJob,
  } = useWorkspaceNavigation(navigationLocked);
  const handleMigrationBusy = useCallback(
    (busy: boolean, activeJob: boolean) => {
      setMigrating(busy);
      if (activeJob) revealDatabaseJob();
    },
    [revealDatabaseJob, setMigrating],
  );
  const addRel = useAddRelationship();

  // Parsed session lives here; the graph can be replaced as manual links are added.
  const [session, setSession] = useSessionState<ParseMultipleResult | null>(
    "runtime.files.session",
    null,
  );
  const activeSession = useRef<string | null>(null);
  const sessionGeneration = useRef(0);
  useEffect(() => {
    activeSession.current = session?.sessionId ?? null;
  }, [session?.sessionId]);
  const [graph, setGraph] = useSessionState<DbfRelationshipGraph | null>(
    "runtime.files.graph",
    null,
  );
  // Nothing survives a reload: when the page goes away the server wipes this session's files.
  useEffect(() => closeSessionOnExit(() => activeSession.current), []);
  // Only a session a running transfer still reads survives a reload (see recoverRunningWork);
  // it comes back from the server's memory, never from the browser.
  const [reattaching, setReattaching] = useState(() => lastSession() !== null);
  useEffect(() => {
    const id = lastSession();
    if (!id) return;
    let disposed = false;
    apiRequest("GET /dbf/session/:id", { params: { id } })
      .then((result) => {
        if (disposed) return;
        activeSession.current = result.sessionId;
        setSession(result);
        setGraph(result.graph);
      })
      .catch(() => {
        if (!disposed) rememberSession(null);
      })
      .finally(() => {
        if (!disposed) setReattaching(false);
      });
    return () => {
      disposed = true;
    };
  }, [setGraph, setSession]);

  const handleParse = (files: File[]) => {
    const generation = ++sessionGeneration.current;
    void parse
      .mutate({ files })
      .then((result) => {
        if (generation !== sessionGeneration.current) return;
        activeSession.current = result.sessionId;
        setSession(result);
        setGraph(result.graph);
        rememberSession(result.sessionId);
      })
      .catch(() => {
        /* surfaced via parse.state */
      });
  };

  const handleAdd = async (
    input: AddManualRelationshipInput,
  ): Promise<void> => {
    const next = await addRel.mutate(input);
    if (activeSession.current === input.sessionId) setGraph(next);
  };

  // A table re-read with another encoding: swap it in, the graph may have changed with its field names.
  const handleFileChange = (
    file: DbfFilePreview,
    nextGraph: DbfRelationshipGraph,
    sessionId: string,
  ) => {
    if (activeSession.current !== sessionId) return;
    setSession(
      (s) =>
        s && {
          ...s,
          files: s.files.map((f) => (f.fileName === file.fileName ? file : f)),
        },
    );
    setGraph(nextGraph);
  };

  const reset = () => {
    if (hasActiveImport()) return;
    sessionGeneration.current++;
    activeSession.current = null;
    // Free the uploaded files on the server; a failure only means the session already expired.
    if (session) {
      void apiRequest("DELETE /dbf/session/:id", {
        params: { id: session.sessionId },
      }).catch(() => {});
    }
    rememberSession(null);
    dispatch(scopeCleared("files"));
    parse.reset();
    addRel.reset();
    setSession(null);
    setGraph(null);
  };

  return (
    <AppSidebar
      page={page}
      locked={navigationLocked}
      busy={importing || migrating || parse.isPending}
      onNavigate={navigate}
    >
      <main className="workspace-main">
        {page === "home" && (
          <WorkspaceHome locked={navigationLocked} onNavigate={navigate} />
        )}
        <div hidden={page !== "transfer" && page !== "upgrade"}>
          {databaseOpened && (
            <DatabaseMigrationPanel
              mode={databaseMode}
              onModeChange={navigate}
              onBusy={handleMigrationBusy}
            />
          )}
        </div>
        <div hidden={page !== "editor"}>
          {editorOpened && (
            <Suspense
              fallback={<p role="status">{translate("Loading editor…")}</p>}
            >
              <SqlWorkspace
                dump={dump}
                explorer={sqlExplorer}
                onExplorerChange={setSqlExplorer}
              />
            </Suspense>
          )}
        </div>
        <div hidden={page !== "dump"}>
          {dumpOpened && (
            <SqlDumpPanel
              dump={dump}
              navigationLocked={navigationLocked}
              onOpenInEditor={() => {
                setSqlExplorer({ source: "dump", panel: "schema" });
                navigate("editor");
              }}
            />
          )}
        </div>
        <div hidden={page !== "graphql"}>
          {graphqlOpened && (
            <Suspense fallback={<p>{translate("Checking…")}</p>}>
              <GraphqlWorkspace />
            </Suspense>
          )}
        </div>
        <div hidden={page !== "tools"}>
          {toolsOpened && <Suspense fallback={<p>{translate("Checking\u2026")}</p>}><DataToolsPanel /></Suspense>}
        </div>
        <div hidden={page !== "dbf"}>
          {dbfOpened && <Suspense fallback={<p>{translate("Checking\u2026")}</p>}><DbfEditorPanel /></Suspense>}
        </div>
        <div hidden={page !== "files"}>
          <WorkspaceOverview
            session={session}
            graph={graph}
            working={reattaching || parse.isPending}
            visible={page === "files"}
            actions={
              session && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={importing}
                  onClick={reset}
                >
                  <RotateCcw /> {translate("New session")}
                </Button>
              )
            }
          />
          <div className="workspace-grid">
            <aside id="destination" className="workspace-sidebar">
              <DatabaseDiscovery />
            </aside>
            <div className="workspace-content">
              {reattaching && !session ? (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />{" "}
                  {translate("Reconnecting to the running transfer…")}
                </p>
              ) : !session ? (
                <section id="source" className="workspace-card">
                  <div className="workspace-section-heading">
                    <span className="workspace-step-index">02</span>
                    <div>
                      <h2>{translate("Source data")}</h2>
                      <p>
                        {translate(
                          "Add table files together with their memo files and indexes.",
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="workspace-card-body">
                    <FileDropzone
                      isPending={parse.isPending}
                      errorMessage={
                        parse.state.status === "error"
                          ? errorMessage(parse.state.error)
                          : undefined
                      }
                      onSubmit={handleParse}
                    />
                  </div>
                </section>
              ) : (
                <>
                  <section id="source" className="workspace-card">
                    <div className="workspace-section-heading">
                      <span className="workspace-step-index">02</span>
                      <div>
                        <h2>{translate("Source data")}</h2>
                        <p>
                          {translate(
                            "Review encoding, columns and sample records.",
                          )}
                        </p>
                      </div>
                      <span className="workspace-section-tag">
                        {translate("Tables")}: {session.files.length}
                      </span>
                    </div>
                    <div className="workspace-card-body">
                      <FileTabs
                        key={session.sessionId}
                        sessionId={session.sessionId}
                        files={session.files}
                        onFileChange={(file, nextGraph) =>
                          handleFileChange(file, nextGraph, session.sessionId)
                        }
                      />
                    </div>
                  </section>
                  {graph && (
                    <section id="review" className="workspace-card">
                      <div className="workspace-section-heading">
                        <span className="workspace-step-index">03</span>
                        <div>
                          <h2>{translate("Verification")}</h2>
                          <p>
                            {translate(
                              "Review relationships between tables before transferring.",
                            )}
                          </p>
                        </div>
                      </div>
                      <div className="workspace-card-body">
                        <RelationshipsPanel
                          sessionId={session.sessionId}
                          files={session.files}
                          graph={graph}
                          isAdding={addRel.isPending}
                          addError={
                            addRel.state.status === "error"
                              ? errorMessage(addRel.state.error)
                              : undefined
                          }
                          onAdd={handleAdd}
                          onGraphChange={setGraph}
                        />
                      </div>
                    </section>
                  )}
                  {graph && (
                    <section id="transfer" className="workspace-card">
                      <div className="workspace-section-heading">
                        <span className="workspace-step-index">04</span>
                        <div>
                          <h2>{translate("Transfer")}</h2>
                          <p>
                            {translate(
                              "Choose a DBMS, review the plan and start the import.",
                            )}
                          </p>
                        </div>
                      </div>
                      <div className="workspace-card-body">
                        <ExportPanel
                          key={session.sessionId}
                          sessionId={session.sessionId}
                          graph={graph}
                        />
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </main>
      <ActivityConsole />
    </AppSidebar>
  );
}
