import { createRequire } from 'module';

export type NodeSqlite = typeof import('node:sqlite');

/** node:sqlite, loaded on first use so the gateway starts without its experimental warning. */
export function nodeSqlite(): NodeSqlite {
  return createRequire(__filename)('node:sqlite') as NodeSqlite;
}
