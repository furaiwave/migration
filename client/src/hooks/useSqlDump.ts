import { useCallback, useEffect, useRef, useState } from "react";
import { SQL_DUMP_MAX_BYTES, SQL_DUMP_TOO_LARGE, type DumpDialect, type DumpSchema } from "@/lib/sqlDump";

export type DumpFormat = DumpDialect | "auto";
type ReadState = {
  file: File | null;
  fileName: string;
  schema: DumpSchema | null;
  busy: boolean;
  error: string;
};
const empty: ReadState = { file: null, fileName: "", schema: null, busy: false, error: "" };

export function useSqlDump() {
  const [state, setState] = useState(empty);
  const [format, setFormat] = useState<DumpFormat>("auto");
  const running = useRef<Worker | null>(null);
  const uploaded = useRef<File | null>(null);

  const stop = useCallback(() => {
    const worker = running.current;
    running.current = null;
    worker?.terminate();
  }, []);
  useEffect(() => stop, [stop]);

  const clear = useCallback(() => {
    stop();
    uploaded.current = null;
    setState(empty);
  }, [stop]);

  const load = useCallback(
    (file: File | undefined, dialect = format) => {
      if (!file) return;
      stop();
      uploaded.current = file;
      const initial = { ...empty, fileName: file.name };
      setState({ ...initial, busy: true });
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
          setState({ ...initial, file: schema ? file : null, schema, error });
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
          ...initial,
          error:
            error instanceof Error ? error.message : "Could not read SQL dump.",
        });
      }
    },
    [format, stop],
  );

  const chooseFormat = useCallback(
    (value: DumpFormat) => {
      setFormat(value);
      if (uploaded.current) load(uploaded.current, value);
    },
    [load],
  );

  return { ...state, format, load, clear, chooseFormat };
}

export type SqlDumpLoader = ReturnType<typeof useSqlDump>;
