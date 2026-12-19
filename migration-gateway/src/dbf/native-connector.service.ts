import type { Readable, Writable } from 'stream';
import {
  queryResult,
  type NativeQueryResult,
} from '../types/native-query.types';
import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { spawn, type ChildProcessByStdio } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import { sqliteFile } from '../sqlite-files';
export type NativeEngine =
  | 'mysql'
  | 'mongo'
  | 'postgres'
  | 'mssql'
  | 'redis'
  | 'sqlite';
export interface NativeServer {
  id: string;
  engine: NativeEngine;
  label: string;
  host: string;
  port: number;
  source: string;
  reachable: boolean;
  protocolConfirmed: boolean;
}
export interface NativeDiscovery {
  servers: NativeServer[];
  warnings: string[];
}
export interface NativeConnection {
  engine: NativeEngine;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  uri?: string;
  /** SQLite: the token from the desktop app's file dialog (the connector receives the path). */
  file?: string;
  /** SQLite: open the file read-only. */
  readOnly?: boolean;
}
/** What the connector receives: SQLite tokens resolved to paths, nothing else changed. */
function forConnector(connection: NativeConnection): NativeConnection {
  if (connection.engine === 'sqlite') {
    const { path: file } = sqliteFile(connection.file);
    return connection.readOnly
      ? { engine: 'sqlite', file, readOnly: true }
      : { engine: 'sqlite', file };
  }
  if (connection.file !== undefined || connection.readOnly !== undefined)
    throw new BadRequestException('A file belongs only to SQLite connections');
  return connection;
}
export interface NativeConnectionInfo {
  serverVersion: string;
  databases: string[];
  connector: 'rust';
  elapsedMs?: number;
}
export interface NativeEndpoint {
  host: string;
  port: number;
}
export interface NativeDiagnostic extends NativeEndpoint {
  status:
    | 'reachable'
    | 'refused'
    | 'timeout'
    | 'unreachable'
    | 'dnsError'
    | 'dnsTimeout';
  elapsedMs: number;
  resolvedAddresses: string[];
}
export interface NativeSchema {
  engine: NativeEngine;
  database: string;
  elapsedMs: number;
  truncated: boolean;
  objects: {
    schema: string;
    name: string;
    kind: 'table' | 'view' | 'collection';
    columns: {
      name: string;
      dataType: string;
      nullable: boolean;
      ordinal: number;
    }[];
  }[];
}
/** Tables, primary keys and foreign keys of one database, as the ER diagram draws them. */
export interface NativeDiagram {
  engine: NativeEngine;
  database: string;
  elapsedMs: number;
  truncated: boolean;
  tables: {
    schema: string;
    name: string;
    kind: 'table' | 'view' | 'collection';
    columns: {
      name: string;
      dataType: string;
      nullable: boolean;
      ordinal: number;
      primaryKey: boolean;
    }[];
  }[];
  foreignKeys: {
    name: string;
    schema: string;
    table: string;
    columns: string[];
    refSchema: string;
    refTable: string;
    refColumns: string[];
    onDelete: string;
    onUpdate: string;
  }[];
}
type NativeRequest =
  | { command: 'diagram'; connection: NativeConnection; schema?: string }
  | { command: 'tools'; manifest: string }
  | {
      command: 'schemaCompare';
      source: NativeConnection;
      target: NativeConnection;
      sourceSchema?: string;
      targetSchema?: string;
    }
  | {
      command: 'query';
      connection: NativeConnection;
      sql: string;
      maxRows: number;
    }
  | { command: 'discover' }
  | { command: 'test' | 'catalog' | 'inspect'; connection: NativeConnection }
  | { command: 'diagnose'; endpoint: NativeEndpoint }
  | { command: 'wipe'; root: string; targets: string[] }
  | ({ command: 'dbfWrite' } & NativeDbfWrite);

/**
 * One DBF record for the connector to write while it holds the record locks of the programs that
 * share the table. Records are base64; `expected` is the record as the editor read it.
 */
export interface NativeDbfWrite {
  path: string;
  headerLength: number;
  recordLength: number;
  recno?: number;
  expected?: string;
  data: string;
  date: [number, number, number];
}

/** What the Rust connector overwrote and deleted; failed entries are counted, never named. */
export interface NativeWipeReport {
  connector: 'rust';
  operation: 'wipe';
  files: number;
  bytes: number;
  failed: number;
}
function wipeResult(value: unknown): value is NativeWipeReport {
  return (
    record(value) &&
    value.connector === 'rust' &&
    value.operation === 'wipe' &&
    ['files', 'bytes', 'failed'].every(
      (key) => typeof value[key] === 'number' && Number.isFinite(value[key]),
    )
  );
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v: unknown) => typeof v === 'string');
function discoveryResult(value: unknown): value is NativeDiscovery {
  return (
    record(value) &&
    strings(value.warnings) &&
    Array.isArray(value.servers) &&
    value.servers.every(
      (s: unknown) =>
        record(s) &&
        typeof s.engine === 'string' &&
        ['mysql', 'mongo', 'postgres', 'mssql', 'redis'].includes(s.engine) &&
        ['id', 'label', 'host', 'source'].every(
          (k) => typeof s[k] === 'string',
        ) &&
        typeof s.host === 'string' &&
        s.host.trim().length > 0 &&
        typeof s.port === 'number' &&
        Number.isInteger(s.port) &&
        s.port >= 1 &&
        s.port <= 65535 &&
        typeof s.reachable === 'boolean' &&
        typeof s.protocolConfirmed === 'boolean',
    )
  );
}
function connectionResult(value: unknown): value is NativeConnectionInfo {
  return (
    record(value) &&
    typeof value.serverVersion === 'string' &&
    strings(value.databases) &&
    value.connector === 'rust' &&
    (value.elapsedMs === undefined ||
      (typeof value.elapsedMs === 'number' &&
        Number.isSafeInteger(value.elapsedMs) &&
        value.elapsedMs >= 0))
  );
}
function diagnosticResult(value: unknown): value is NativeDiagnostic {
  return (
    record(value) &&
    typeof value.host === 'string' &&
    typeof value.port === 'number' &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535 &&
    typeof value.status === 'string' &&
    [
      'reachable',
      'refused',
      'timeout',
      'unreachable',
      'dnsError',
      'dnsTimeout',
    ].includes(value.status) &&
    typeof value.elapsedMs === 'number' &&
    Number.isSafeInteger(value.elapsedMs) &&
    value.elapsedMs >= 0 &&
    strings(value.resolvedAddresses)
  );
}
function diagramResult(value: unknown): value is NativeDiagram {
  const text = (v: unknown) => typeof v === 'string';
  const names = (v: unknown) =>
    Array.isArray(v) && v.length >= 1 && v.length <= 64 && v.every(text);
  return (
    record(value) &&
    typeof value.engine === 'string' &&
    ['mysql', 'mongo', 'postgres', 'mssql', 'sqlite'].includes(value.engine) &&
    text(value.database) &&
    typeof value.truncated === 'boolean' &&
    typeof value.elapsedMs === 'number' &&
    Number.isSafeInteger(value.elapsedMs) &&
    value.elapsedMs >= 0 &&
    Array.isArray(value.tables) &&
    value.tables.length <= 1000 &&
    value.tables.every(
      (table: unknown) =>
        record(table) &&
        text(table.schema) &&
        text(table.name) &&
        typeof table.kind === 'string' &&
        ['table', 'view', 'collection'].includes(table.kind) &&
        Array.isArray(table.columns) &&
        table.columns.length <= 20000 &&
        table.columns.every(
          (column: unknown) =>
            record(column) &&
            text(column.name) &&
            text(column.dataType) &&
            typeof column.nullable === 'boolean' &&
            typeof column.primaryKey === 'boolean' &&
            typeof column.ordinal === 'number' &&
            Number.isSafeInteger(column.ordinal) &&
            column.ordinal >= 1,
        ),
    ) &&
    Array.isArray(value.foreignKeys) &&
    value.foreignKeys.length <= 5000 &&
    value.foreignKeys.every(
      (key: unknown) =>
        record(key) &&
        [
          'name',
          'schema',
          'table',
          'refSchema',
          'refTable',
          'onDelete',
          'onUpdate',
        ].every((k) => text(key[k])) &&
        names(key.columns) &&
        names(key.refColumns) &&
        (key.columns as unknown[]).length ===
          (key.refColumns as unknown[]).length,
    )
  );
}
function schemaResult(value: unknown): value is NativeSchema {
  return (
    record(value) &&
    typeof value.engine === 'string' &&
    ['mysql', 'mongo', 'postgres', 'mssql', 'redis', 'sqlite'].includes(
      value.engine,
    ) &&
    typeof value.database === 'string' &&
    typeof value.truncated === 'boolean' &&
    typeof value.elapsedMs === 'number' &&
    Number.isSafeInteger(value.elapsedMs) &&
    value.elapsedMs >= 0 &&
    Array.isArray(value.objects) &&
    value.objects.length <= 200 &&
    value.objects.every(
      (object: unknown) =>
        record(object) &&
        typeof object.schema === 'string' &&
        typeof object.name === 'string' &&
        typeof object.kind === 'string' &&
        ['table', 'view', 'collection'].includes(object.kind) &&
        Array.isArray(object.columns) &&
        object.columns.length <= 2000 &&
        object.columns.every(
          (column: unknown) =>
            record(column) &&
            typeof column.name === 'string' &&
            typeof column.dataType === 'string' &&
            typeof column.nullable === 'boolean' &&
            typeof column.ordinal === 'number' &&
            Number.isSafeInteger(column.ordinal) &&
            column.ordinal >= 1,
        ),
    )
  );
}
@Injectable()
export class NativeConnectorService {
  private readonly binary = this.findBinary();
  private active = 0;
  private discovery?: Promise<NativeDiscovery>;
  private findBinary(): string | undefined {
    const name =
      process.platform === 'win32' ? 'db-connector.exe' : 'db-connector';
    const configured = process.env.DBF_CONNECTOR_BIN;
    // An explicitly selected packaged binary must never fall back to an old development build.
    if (configured !== undefined)
      return path.isAbsolute(configured)
        ? path.normalize(configured)
        : undefined;
    const candidates = [
      path.resolve(
        process.cwd(),
        '../native/db-connector/target/release',
        name,
      ),
      path.resolve(process.cwd(), 'native/db-connector/target/release', name),
    ];
    return candidates.find((p) => existsSync(p));
  }

  discover(): Promise<NativeDiscovery> {
    // Coalesce concurrent scans from multiple panels/windows.
    this.discovery ??= this.run<NativeDiscovery>({
      command: 'discover',
    }).finally(() => {
      this.discovery = undefined;
    });
    return this.discovery;
  }
  test(connection: NativeConnection): Promise<NativeConnectionInfo> {
    return this.run({ command: 'test', connection: forConnector(connection) });
  }
  catalog(connection: NativeConnection): Promise<NativeConnectionInfo> {
    return this.run({
      command: 'catalog',
      connection: forConnector(connection),
    });
  }
  diagnose(endpoint: NativeEndpoint): Promise<NativeDiagnostic> {
    return this.run({ command: 'diagnose', endpoint });
  }
  /** The ER diagram of the connection's database; `schema` narrows PostgreSQL and SQL Server. */
  diagram(
    connection: NativeConnection,
    schema?: string,
  ): Promise<NativeDiagram> {
    return this.run({
      command: 'diagram',
      connection: forConnector(connection),
      ...(schema ? { schema } : {}),
    });
  }
  inspect(connection: NativeConnection): Promise<NativeSchema> {
    return this.run({
      command: 'inspect',
      connection: forConnector(connection),
    });
  }
  query(
    connection: NativeConnection,
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
  ): Promise<NativeQueryResult> {
    if (!['mysql', 'postgres', 'mssql', 'sqlite'].includes(connection.engine))
      throw new BadRequestException(
        'The SQL editor supports PostgreSQL, MySQL, SQL Server and SQLite',
      );
    return this.run(
      { command: 'query', connection: forConnector(connection), sql, maxRows },
      signal,
    );
  }
  tools(
    manifest: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.run({ command: 'tools', manifest }, signal);
  }
  schemaCompare(
    source: NativeConnection,
    target: NativeConnection,
    sourceSchema?: string,
    targetSchema?: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.run(
      {
        command: 'schemaCompare',
        source: forConnector(source),
        target: forConnector(target),
        sourceSchema,
        targetSchema,
      },
      signal,
    );
  }
  /** True when the Rust connector binary is present (wipe falls back to plain deletion otherwise). */
  get available(): boolean {
    return !!this.binary && existsSync(this.binary);
  }
  /** Write one DBF record under the other programs' record locks; returns its number. */
  dbfWrite(change: NativeDbfWrite): Promise<{ recno: number }> {
    return this.run({ command: 'dbfWrite', ...change });
  }
  /** Overwrite with zeros and delete `targets`, which must lie inside the marked `root`. */
  wipe(root: string, targets: string[]): Promise<NativeWipeReport> {
    return this.run({ command: 'wipe', root, targets });
  }
  private async run<T>(
    request: NativeRequest,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted)
      throw new BadRequestException('SQL execution was stopped');
    if (!this.binary || !existsSync(this.binary))
      throw new ServiceUnavailableException(
        'Rust connector is not built. Run cargo build --release --locked in native/db-connector, then rebuild desktop.',
      );
    if (this.active >= 4)
      throw new ServiceUnavailableException('Connector is busy; retry shortly');
    const input = JSON.stringify(request);
    if (
      Buffer.byteLength(input, 'utf8') >
      (request.command === 'query' || request.command === 'dbfWrite'
        ? 262144
        : 65536)
    )
      throw new BadRequestException('Connector request is too large');
    this.active++;
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(this.binary, [], {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      this.active--;
      throw new ServiceUnavailableException('Rust connector could not start');
    }
    // Never read or report stderr: native driver errors can contain connection data.
    return new Promise<T>((resolve, reject) => {
      const chunks: string[] = [];
      let outputBytes = 0;
      let ended = false;
      const finish = (error?: Error, value?: T) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.active--;
        if (error) reject(error);
        else resolve(value!);
      };
      const abort = () => {
        child.kill();
        finish(new BadRequestException('SQL execution was stopped'));
      };
      const timer = setTimeout(
        () => {
          child.kill();
          finish(new ServiceUnavailableException('Rust connector timed out'));
        },
        request.command === 'tools' || request.command === 'wipe'
          ? 2 * 60 * 60 * 1000
          : request.command === 'schemaCompare'
            ? 200000
            : request.command === 'query'
              ? 35000
              : request.command === 'diagram'
                ? 25000
                : 20000,
      );
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      child.on('error', () =>
        finish(
          new ServiceUnavailableException('Rust connector could not start'),
        ),
      );
      child.stdin.on('error', () => {
        /* The close/error event reports a failed connector. */
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (ended) return;
        outputBytes += Buffer.byteLength(chunk);
        if (
          outputBytes <=
          (request.command === 'query'
            ? 4
            : request.command === 'diagram'
              ? 9
              : 1) *
            1024 *
            1024
        )
          chunks.push(chunk);
        else {
          child.kill();
          finish(
            new ServiceUnavailableException('Invalid Rust connector response'),
          );
        }
      });
      child.on('close', (code) => {
        if (ended) return;
        if (code !== 0)
          return finish(
            new ServiceUnavailableException(
              'Rust connector exited unexpectedly',
            ),
          );
        try {
          const parsed: unknown = JSON.parse(chunks.join(''));
          if (!record(parsed)) throw new Error('Invalid connector envelope');
          const valid =
            request.command === 'wipe'
              ? wipeResult(parsed.result)
              : request.command === 'dbfWrite'
                ? record(parsed.result) &&
                  Number.isInteger(parsed.result.recno) &&
                  Number(parsed.result.recno) >= 1
                : request.command === 'tools' ||
                    request.command === 'schemaCompare'
                  ? record(parsed.result) &&
                    parsed.result.connector === 'rust' &&
                    (request.command === 'schemaCompare'
                      ? parsed.result.operation === 'schemaCompare'
                      : [
                          'integrity',
                          'quality',
                          'reconcile',
                          'export',
                        ].includes(String(parsed.result.operation)))
                  : request.command === 'query'
                    ? queryResult(parsed.result)
                    : request.command === 'discover'
                      ? discoveryResult(parsed.result)
                      : request.command === 'diagnose'
                        ? diagnosticResult(parsed.result)
                        : request.command === 'inspect'
                          ? schemaResult(parsed.result)
                          : request.command === 'diagram'
                            ? diagramResult(parsed.result)
                            : connectionResult(parsed.result);
          if (parsed.ok === true && valid)
            finish(undefined, parsed.result as T);
          else if (parsed.ok === true)
            throw new Error('Invalid connector result');
          else
            finish(
              new BadRequestException(
                typeof parsed.error === 'string'
                  ? parsed.error
                  : 'Native connection failed',
              ),
            );
        } catch {
          finish(
            new ServiceUnavailableException('Invalid Rust connector response'),
          );
        }
      });
      child.stdout.on('error', () => {
        child.kill();
        finish(new ServiceUnavailableException('Rust connector output failed'));
      });
      try {
        child.stdin.end(input);
      } catch {
        child.kill();
        finish(new ServiceUnavailableException('Rust connector input failed'));
      }
    });
  }
}
