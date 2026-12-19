import { trackStartedFileImport } from "@/lib/fileImportJobs";
import { apiRequest } from "@/client/client";
import type {
  SqlDialect,
  SqlConnectionInput,
  SqlImportOptions,
} from "@/api/api.types";
import { useApiMutation } from "./useApiMutation";
/** A SQLite file is named only by its token; server connections go as entered. */
const connectionOf = (dialect: SqlDialect, connection: SqlConnectionInput) => {
  if (dialect === "sqlite") return { file: connection.file ?? "" };
  const { file, fileName, ...server } = connection;
  void file;
  void fileName;
  return server;
};
const test = (input: { dialect: SqlDialect; connection: SqlConnectionInput }) =>
  apiRequest("POST /dbf/native/test-connection", {
    body:
      input.dialect === "sqlite"
        ? { engine: "sqlite", file: input.connection.file ?? "" }
        : {
            ...connectionOf(input.dialect, input.connection),
            engine: input.dialect,
          },
  });
const plan = (input: {
  dialect: SqlDialect;
  sessionId: string;
  options: SqlImportOptions;
}) =>
  apiRequest("POST /dbf/session/:id/sql/:dialect/plan", {
    params: { id: input.sessionId, dialect: input.dialect },
    body: input.options,
  });
const start = (input: {
  dialect: SqlDialect;
  sessionId: string;
  options: SqlImportOptions;
  connection: SqlConnectionInput;
}) =>
  apiRequest("POST /dbf/session/:id/sql/:dialect/import", {
    params: { id: input.sessionId, dialect: input.dialect },
    body: {
      ...connectionOf(input.dialect, input.connection),
      ...input.options,
    },
  }).then((status) =>
    trackStartedFileImport(input.sessionId, input.dialect, status),
  );
export const useSqlConnectionTest = () => useApiMutation(test);
export const useSqlPlan = () => useApiMutation(plan);
export const useSqlImport = () => useApiMutation(start);
export const fetchSqlImport = (dialect: SqlDialect, jobId: string) =>
  apiRequest("GET /dbf/sql/:dialect/import/:jobId", {
    params: { dialect, jobId },
  });
export const cancelSqlImport = (dialect: SqlDialect, jobId: string) =>
  apiRequest("DELETE /dbf/sql/:dialect/import/:jobId", {
    params: { dialect, jobId },
  });

const catalog = (input: {
  dialect: SqlDialect;
  connection: SqlConnectionInput;
}) =>
  apiRequest("POST /dbf/native/catalog", {
    body:
      input.dialect === "sqlite"
        ? { engine: "sqlite", file: input.connection.file ?? "" }
        : {
            ...connectionOf(input.dialect, input.connection),
            engine: input.dialect,
          },
  });
export const useSqlCatalog = () => useApiMutation(catalog);
