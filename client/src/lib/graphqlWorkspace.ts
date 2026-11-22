import { parse, print } from "graphql";
import type { GraphqlRequest } from "@/api/graphql.types";
export function graphqlRequest(
  document: string,
  variables: string,
  operationName: string,
): GraphqlRequest {
  parse(document);
  const data: unknown = variables.trim() ? JSON.parse(variables) : {};
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Variables must be a JSON object.");
  const body: GraphqlRequest = {
    query: document,
    variables: data as Record<string, unknown>,
  };
  if (operationName.trim()) body.operationName = operationName.trim();
  if (new TextEncoder().encode(JSON.stringify(body)).length > 96 * 1024)
    throw new Error("The GraphQL request exceeds the 96 KB limit.");
  return body;
}
export function formatGraphql(document: string): string {
  return print(parse(document));
}
export const graphqlExamples = [
  {
    id: "schema",
    operationName: "Schema",
    document:
      "query Schema {\n  __schema {\n    queryType { name fields { name description } }\n    mutationType { name fields { name description } }\n  }\n}",
    variables: {},
  },
  {
    id: "databaseConnection",
    operationName: "Connect",
    document:
      "query Connect($connection: DatabaseConnectionInput!) {\n  databaseConnection(connection: $connection) {\n    serverVersion databases connector elapsedMs\n  }\n}",
    variables: {
      connection: {
        engine: "postgres",
        host: "127.0.0.1",
        port: 5432,
        user: "",
        password: "",
        database: "",
      },
    },
  },
  {
    id: "databaseCatalog",
    operationName: "Catalog",
    document:
      "query Catalog($connection: DatabaseConnectionInput!) {\n  databaseCatalog(connection: $connection) {\n    objects { id schema name format columns { name kind nullable precision scale } }\n  }\n}",
    variables: {
      connection: {
        engine: "mysql",
        host: "127.0.0.1",
        port: 3306,
        user: "",
        password: "",
        database: "",
      },
    },
  },
  {
    id: "prepareMigration",
    operationName: "Plan",
    document:
      "mutation Plan($input: MigrationPlanInput!) {\n  prepareMigration(input: $input) {\n    id mode expiresAt\n    sourceVersion { family version }\n    targetVersion { family version }\n    objects { targetName targetSchema columns { name kind targetType nullable } }\n    warnings\n  }\n}",
    variables: {
      input: {
        mode: "upgrade",
        source: {
          engine: "mysql",
          host: "127.0.0.1",
          port: 3306,
          user: "",
          password: "",
          database: "old_database",
        },
        target: {
          engine: "mysql",
          host: "127.0.0.1",
          port: 3307,
          user: "",
          password: "",
          database: "new_database",
        },
        objects: [
          {
            sourceId: '["old_database","table_name"]',
            targetName: "table_name",
          },
        ],
      },
    },
  },
  {
    id: "migrationStatus",
    operationName: "Status",
    document:
      "query Status($id: ID!) {\n  migrationStatus(id: $id) {\n    id state phase object read written skipped warnings error\n  }\n}",
    variables: { id: "" },
  },
  {
    id: "startMigration",
    operationName: "Start",
    document:
      "mutation Start($planId: ID!) {\n  startMigration(planId: $planId) {\n    id state phase read written skipped warnings error\n  }\n}",
    variables: { planId: "" },
  },
  {
    id: "cancelMigration",
    operationName: "Cancel",
    document:
      "mutation Cancel($jobId: ID!) {\n  cancelMigration(jobId: $jobId) {\n    id state phase read written skipped warnings error\n  }\n}",
    variables: { jobId: "" },
  },
] as const;
