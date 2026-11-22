import type { QueryReport } from "../api/sql-editor.types";
import { LocalizedError } from "@/i18n";
import type { DumpDialect } from "./sqlDump";

export type DumpQueryRequest = {
  file: File;
  dialect: DumpDialect;
  sql: string;
  limit: number;
};

export type DumpQueryResponse =
  | { type: "ready" }
  | { type: "report"; report: QueryReport }
  | { type: "import-error"; detail: string; line?: number };

export class LocalDumpSession {
  private worker: Worker | undefined;
  private rejectQuery: ((reason: unknown) => void) | undefined;
  private initialized = false;

  constructor(readonly file: File, readonly dialect: DumpDialect) {}

  get ready() { return this.initialized; }

  close(reason: unknown = new DOMException("Dump session closed", "AbortError")) {
    this.worker?.terminate();
    this.worker = undefined;
    this.initialized = false;
    this.rejectQuery?.(reason);
  }

  execute(sql: string, limit: number, signal: AbortSignal, onReady: () => void): Promise<QueryReport> {
    signal.throwIfAborted();
    const worker = this.worker ??= new Worker(new URL("./sqlDumpQuery.worker.ts", import.meta.url), { type: "module" });
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const abort = () => this.close(signal.reason);
      const fail = () => this.close(new LocalizedError("Could not load the local SQL engine."));
      const scheduleTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => this.close(new LocalizedError(this.initialized
          ? "Local query timed out. The dump will reload on the next run."
          : "Importing the dump timed out.")), this.initialized ? 30_000 : 120_000);
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.rejectQuery = undefined;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
      };
      this.rejectQuery = reason => { cleanup(); reject(reason); };
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = ({ data }: MessageEvent<DumpQueryResponse>) => {
        if (data.type === "ready") {
          this.initialized = true;
          scheduleTimeout();
          onReady();
        } else if (data.type === "import-error") {
          this.close(data.line
            ? new LocalizedError("Could not import the dump at line {0}. {1}", [data.line, data.detail])
            : new LocalizedError("Could not import the dump. {0}", [data.detail]));
        } else {
          cleanup();
          resolve(data.report);
        }
      };
      worker.onerror = event => { event.preventDefault(); fail(); };
      worker.onmessageerror = fail;
      scheduleTimeout();
      try {
        worker.postMessage({ file: this.file, dialect: this.dialect, sql, limit } satisfies DumpQueryRequest);
      } catch (error) {
        this.close(error);
      }
    });
  }
}
