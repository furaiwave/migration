import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSelector, useSessionFiles, useSessionState } from "@/state/hooks";
import { SQL_DUMP_MAX_BYTES, SQL_DUMP_TOO_LARGE, type DumpDialect, type DumpSchema } from "@/lib/sqlDump";

export type DumpFormat = DumpDialect | "auto";
type ReadState = {
  busy: boolean;
  error: string;
};
const empty: ReadState = { busy: false, error: "" };

export function useSqlDump() {
  const [state, setState] = useState(empty);
  const [format, setFormat] = useSessionState<DumpFormat>("dump.dialect", "auto");
  const [schema, setSchema] = useSessionState<DumpSchema | null>("dump.schema", null);
  const [sourceFiles, setSourceFiles] = useSessionFiles("dump.source");
  const sourceId = useAppSelector(state => state.workspace.files["dump.source"]?.[0]?.id ?? "");
  const running = useRef<Worker | null>(null);
  const uploaded = useRef<File | null>(sourceFiles[0] ?? null);
  const resume = useRef<File | null>(schema ? null : sourceFiles[0] ?? null);

  const stop = useCallback(() => {
    const worker = running.current;
    running.current = null;
    worker?.terminate();
  }, []);
  useEffect(() => stop, [stop]);

  const clear = useCallback(() => {
    stop();
    resume.current = null;
    uploaded.current = null;
    setSourceFiles([]);
    setSchema(null);
    setState(empty);
  }, [stop, setSourceFiles, setSchema]);

  const load = useCallback(
    (file: File | undefined, dialect = format) => {
      if (!file) return;
      stop();
      resume.current = null;
      uploaded.current = file;
      setSourceFiles([file]);
      setSchema(null);
      setState({ ...empty, busy: true });
      try {
        if (file.size > SQL_DUMP_MAX_BYTES) throw new Error(SQL_DUMP_TOO_LARGE);
        const worker = new Worker(
          new URL("../lib/sqlDump.worker.ts", import.meta.url),
          { type: "module" },
        );
        running.current = worker;
        const finish = (schema: DumpSchema | null, error = "") => {
          if (running.current !== worker) return;
          stop();
          setSchema(schema);
          setState({ busy: false, error });
        };
        worker.onmessage = (
          event: MessageEvent<{ schema?: DumpSchema; error?: string }>,
        ) => {
          const { schema, error } = event.data;
          if (schema) finish(schema);
          else finish(null, error ?? "Could not read SQL dump.");
        };
        const fail = () => finish(null, "Could not read SQL dump.");
        worker.onerror = (event) => {
          event.preventDefault();
          fail();
        };
        worker.onmessageerror = fail;
        worker.postMessage({ file, dialect });
      } catch (error) {
        stop();
        setState({
          ...empty,
          error:
            error instanceof Error ? error.message : "Could not read SQL dump.",
        });
      }
    },
    [format, stop, setSourceFiles, setSchema],
  );

  useEffect(() => {
    const file = resume.current;
    if (!file) return;
    let active = true;
    queueMicrotask(() => {
      if (active && resume.current === file) load(file);
    });
    return () => { active = false; };
  }, [load]);

  const chooseFormat = useCallback(
    (value: DumpFormat) => {
      setFormat(value);
      if (uploaded.current) load(uploaded.current, value);
    },
    [load, setFormat],
  );

  return {
    ...state,
    schema,
    file: schema ? sourceFiles[0] ?? null : null,
    fileName: sourceFiles[0]?.name ?? "",
    sourceId,
    format, load, clear, chooseFormat,
  };
}

export type SqlDumpLoader = ReturnType<typeof useSqlDump>;
