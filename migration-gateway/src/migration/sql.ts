import {
  createConnection,
  type Connection as MysqlConnection,
  type ResultSetHeader,
} from 'mysql2';
import { Client, types as pgTypes } from 'pg';
import { serverVersion } from './versions';
import { sqliteFile } from '../sqlite-files';
import { nodeSqlite } from '../node-sqlite';
import { eventLoopTurns } from '../event-loop';
import type * as Mssql from 'mssql';
import type {
  MigrationConnection,
  MigrationObject,
  MigrationColumn,
  PlannedObject,
} from './migration.types';
import {
  identifier,
  qualified,
  sqlType,
  scalarText,
  MigrationError,
  type Source,
  type Target,
  type Row,
} from './model';

export interface SqlConnection {
  query(
    sql: string,
    parameters?: unknown[],
    longRunning?: boolean,
  ): Promise<Row[]>;
  insert(sql: string, parameters: unknown[]): Promise<void>;
  rows(sql: string, signal: AbortSignal): AsyncIterable<Row>;
  close(): Promise<void>;
}
const TIMEOUT = 120_000;
export async function connectSql(
  input: MigrationConnection,
): Promise<SqlConnection> {
  if (input.engine === 'sqlite') return connectSqlite(input);
  if (input.engine === 'mysql') {
    const db: MysqlConnection = createConnection({
      host: input.host,
      port: input.port ?? 3306,
      user: input.user,
      password: input.password,
      database: input.database,
      connectTimeout: 10000,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      jsonStrings: true,
      ssl: input.encrypt
        ? { rejectUnauthorized: !input.trustServerCertificate }
        : undefined,
    });
    db.on('error', () => {});
    try {
      await db.promise().connect();
    } catch (error) {
      db.destroy();
      throw error;
    }
    return {
      query: async (sql, parameters = [], longRunning = false) => {
        const [rows] = await db
          .promise()
          .query({ sql, timeout: longRunning ? 0 : TIMEOUT }, parameters);
        return Array.isArray(rows) ? (rows as Row[]) : [];
      },
      insert: async (sql, parameters) => {
        const [result] = await db
          .promise()
          .execute<ResultSetHeader>(
            { sql, timeout: TIMEOUT },
            parameters as (string | Buffer | boolean | null)[],
          );
        if (result.affectedRows !== 1 || result.warningStatus !== 0)
          throw new MigrationError(
            'MySQL did not insert the row without warnings.',
          );
      },
      rows: async function* (sql, signal) {
        const stream = db.query(sql).stream({ highWaterMark: 32 });
        const abort = () =>
          stream.destroy(new MigrationError('Migration cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        try {
          signal.throwIfAborted();
          for await (const row of stream) {
            signal.throwIfAborted();
            yield row;
          }
        } finally {
          signal.removeEventListener('abort', abort);
          stream.destroy();
        }
      },
      close: () => {
        db.destroy();
        return Promise.resolve();
      },
    };
  }
  if (input.engine === 'postgres') {
    const db = new Client({
      host: input.host,
      port: input.port ?? 5432,
      user: input.user,
      password: input.password,
      database: input.database,
      connectionTimeoutMillis: 10000,
      ssl: input.encrypt
        ? { rejectUnauthorized: !input.trustServerCertificate }
        : false,
      // pg defaults round timestamp fractions and int8 values when coerced to JS primitives.
      types: {
        getTypeParser: (oid: number) => {
          if ([1082, 1114, 1184, 20, 1700, 114, 3802].includes(oid))
            return (value: string) => value;
          return pgTypes.getTypeParser(oid) as (value: string) => unknown;
        },
      },
    });
    db.on('error', () => {});
    try {
      await db.connect();
    } catch (error) {
      await db.end().catch(() => {});
      throw error;
    }
    return {
      query: async (sql, parameters = [], longRunning = false) => {
        const options = {
          text: sql,
          values: parameters,
          query_timeout: longRunning ? 0 : TIMEOUT,
        };
        return (await db.query<Row>(options)).rows;
      },
      insert: async (sql, parameters) => {
        const result = await db.query(sql, parameters);
        if (result.rowCount !== 1)
          throw new MigrationError(
            'PostgreSQL did not confirm one inserted row.',
          );
      },
      rows: async function* (sql, signal) {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        try {
          await db.query(
            'DECLARE migration_cursor NO SCROLL CURSOR FOR ' + sql,
          );
          while (true) {
            signal.throwIfAborted();
            const result = await db.query(
              'FETCH FORWARD 250 FROM migration_cursor',
            );
            if (!result.rows.length) break;
            for (const row of result.rows) {
              signal.throwIfAborted();
              yield row;
            }
          }
        } finally {
          await db.query('ROLLBACK').catch(() => {});
        }
      },
      close: () => db.end(),
    };
  }
  const mssql = (await import('mssql')).default;
  const pool = new mssql.ConnectionPool({
    server: input.host!,
    port: input.port ?? 1433,
    user: input.user,
    password: input.password,
    database: input.database,
    connectionTimeout: 10000,
    requestTimeout: TIMEOUT,
    pool: { max: 1, min: 0 },
    options: {
      encrypt: input.encrypt ?? true,
      trustServerCertificate: input.trustServerCertificate ?? false,
    },
  });
  pool.on('error', () => {});
  try {
    await pool.connect();
  } catch (error) {
    await pool.close().catch(() => {});
    throw error;
  }
  let tx: Mssql.Transaction | undefined;
  const request = (longRunning = false) => {
    const connection = (tx ?? pool) as {
      request(options?: { requestTimeout: number }): Mssql.Request;
    };
    return connection.request(longRunning ? { requestTimeout: 0 } : undefined);
  };
  const execute = (sql: string, parameters: unknown[], longRunning = false) => {
    const req = request(longRunning);
    parameters.forEach((value, i) =>
      req.input(
        'p' + i,
        Buffer.isBuffer(value)
          ? mssql.VarBinary(mssql.MAX)
          : typeof value === 'boolean'
            ? mssql.Bit
            : mssql.NVarChar(mssql.MAX),
        Buffer.isBuffer(value) || typeof value === 'boolean' || value === null
          ? value
          : scalarText(value),
      ),
    );
    return req.query<Row>(sql);
  };
  return {
    query: async (sql, parameters = [], longRunning = false) => {
      if (sql === 'BEGIN') {
        tx = new mssql.Transaction(pool);
        await tx.begin();
        return [];
      }
      if (sql === 'COMMIT') {
        await tx!.commit();
        tx = undefined;
        return [];
      }
      if (sql === 'ROLLBACK') {
        if (tx) await tx.rollback();
        tx = undefined;
        return [];
      }
      return (await execute(sql, parameters, longRunning)).recordset ?? [];
    },
    insert: async (sql, parameters) => {
      const result = await execute(sql, parameters);
      if (result.rowsAffected[0] !== 1)
        throw new MigrationError(
          'SQL Server did not confirm one inserted row.',
        );
    },
    rows: async function* (sql, signal) {
      const req = request(true);
      const stream = req.toReadableStream({ highWaterMark: 32 });
      const abort = () => {
        req.cancel();
        stream.destroy(new MigrationError('Migration cancelled'));
      };
      signal.addEventListener('abort', abort, { once: true });
      // The stream forwards request errors; consume the query promise to avoid an unhandled rejection.
      void req
        .query(sql)
        .catch((error: unknown) =>
          stream.destroy(
            error instanceof Error ? error : new Error('SQL query failed'),
          ),
        );
      try {
        signal.throwIfAborted();
        for await (const row of stream) {
          signal.throwIfAborted();
          yield row;
        }
      } finally {
        signal.removeEventListener('abort', abort);
        req.cancel();
        stream.destroy();
      }
    },
    close: () => pool.close(),
  };
}

/** SQLite values as the other drivers return them: 64-bit integers as exact text, blobs as Buffers. */
function sqliteRow(row: Record<string, unknown>): Row {
  const out = Object.create(null) as Row;
  for (const [key, value] of Object.entries(row))
    out[key] =
      typeof value === 'bigint'
        ? value.toString()
        : value instanceof Uint8Array
          ? Buffer.from(value)
          : value;
  return out;
}
function sqliteParameter(value: unknown) {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value;
}
/** A SQLite file opened in place through node:sqlite. Statements run synchronously, one at a time. */
function connectSqlite(input: MigrationConnection): Promise<SqlConnection> {
  const { path } = sqliteFile(input.file);
  const { DatabaseSync } = nodeSqlite();
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  // Inserts repeat one statement per row: prepare it once.
  const statements = new Map<string, ReturnType<typeof db.prepare>>();
  const prepare = (sql: string) => {
    let statement = statements.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      statement.setReadBigInts(true);
      if (statements.size < 64) statements.set(sql, statement);
    }
    return statement;
  };
  return Promise.resolve({
    query: (sql, parameters = []) =>
      Promise.resolve(
        prepare(sql)
          .all(...(parameters.map(sqliteParameter) as never[]))
          .map((row) => sqliteRow(row as Record<string, unknown>)),
      ),
    insert: (sql, parameters) => {
      const result = prepare(sql).run(
        ...(parameters.map(sqliteParameter) as never[]),
      );
      if (Number(result.changes) !== 1)
        throw new MigrationError('SQLite did not confirm one inserted row.');
      return Promise.resolve();
    },
    rows: async function* (sql, signal) {
      // Reading and writing share one loop: these turns let Stop, status and the window through.
      const turn = eventLoopTurns();
      for (const row of prepare(sql).iterate()) {
        signal.throwIfAborted();
        yield sqliteRow(row);
        await turn();
      }
    },
    close: () => {
      if (db.isOpen) db.close();
      return Promise.resolve();
    },
  });
}
/** Kinds from SQLite's declared column types (type affinity plus the usual names). */
export function sqliteKind(declared: string): MigrationColumn['kind'] | null {
  const type = declared.toLowerCase();
  if (!type.trim()) return null;
  if (type.includes('bool')) return 'boolean';
  if (/datetime|timestamp/.test(type)) return 'datetime';
  if (/^date\b/.test(type)) return 'date';
  if (type.includes('json')) return 'json';
  if (type.includes('int')) return 'integer';
  if (/char|clob|text/.test(type)) return 'text';
  if (type.includes('blob')) return 'binary';
  if (/real|floa|doub/.test(type)) return 'float';
  if (/dec|num/.test(type)) return 'decimal';
  return 'text';
}
/** Storage types for a SQLite destination. Decimals stay TEXT so no digit is lost to REAL. */
export function sqliteType(kind: MigrationColumn['kind']): string {
  switch (kind) {
    case 'boolean':
    case 'integer':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'binary':
      return 'BLOB';
    default:
      return 'TEXT';
  }
}
export function columnFromMetadata(row: Row): MigrationColumn {
  const type = String(row.type).toLowerCase();
  let kind: MigrationColumn['kind'] = 'text';
  if (
    /^(bool|boolean)$/.test(type) ||
    (type === 'bit' && row.engine === 'mssql')
  )
    kind = 'boolean';
  else if (type === 'bit' && row.engine === 'mysql') kind = 'binary';
  else if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8)$/.test(
      type,
    )
  )
    kind = 'integer';
  else if (/^(decimal|numeric|money|smallmoney)$/.test(type)) kind = 'decimal';
  else if (/^(real|float|double|double precision|float4|float8)$/.test(type))
    kind = 'float';
  else if (
    /^(binary|varbinary|image|bytea|.*blob)$/.test(type) ||
    (/^(timestamp|rowversion)$/.test(type) && row.engine === 'mssql')
  )
    kind = 'binary';
  else if (type === 'date') kind = 'date';
  else if (
    /^(datetime.*|timestamp.*|timestamptz|time(?: .*|tz)?|smalldatetime|datetimeoffset)$/.test(
      type,
    )
  )
    kind = 'datetime';
  else if (/^(json|jsonb)$/.test(type)) kind = 'json';
  const column: MigrationColumn = {
    name: String(row.column),
    kind,
    nullable: row.nullable === 'YES',
  };
  if (kind === 'decimal' || kind === 'integer') {
    column.precision =
      Number(row.precision) || (kind === 'integer' ? 19 : undefined);
    column.scale = Number(row.scale) || 0;
  }
  return column;
}
async function sqlVersion(db: SqlConnection, input: MigrationConnection) {
  if (input.engine === 'sqlite') {
    const rows = await db.query('SELECT sqlite_version() AS version');
    return serverVersion('sqlite', rows[0]?.version);
  }
  const query =
    input.engine === 'mssql'
      ? "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(128)) AS version"
      : input.engine === 'postgres'
        ? "SELECT current_setting('server_version') AS version"
        : 'SELECT VERSION() AS version';
  const rows = await db.query(query);
  return serverVersion(input.engine, rows[0]?.version);
}

export class SqlSource implements Source {
  constructor(
    private readonly db: SqlConnection,
    private readonly input: MigrationConnection,
  ) {}
  version() {
    return sqlVersion(this.db, this.input);
  }
  async objects(): Promise<MigrationObject[]> {
    const engine = this.input.engine;
    if (engine === 'sqlite') return this.sqliteObjects();
    const mysql = engine === 'mysql';
    const rows = await this.db.query(
      `SELECT c.TABLE_SCHEMA AS ${identifier('schema', engine)}, c.TABLE_NAME AS ${identifier('table', engine)},
      c.COLUMN_NAME AS ${identifier('column', engine)}, c.DATA_TYPE AS ${identifier('type', engine)},
      c.IS_NULLABLE AS ${identifier('nullable', engine)}, c.NUMERIC_PRECISION AS ${identifier('precision', engine)},
      c.NUMERIC_SCALE AS ${identifier('scale', engine)}
      FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t
      ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME
      WHERE t.TABLE_TYPE='BASE TABLE' AND ${mysql ? 'c.TABLE_SCHEMA = ?' : "c.TABLE_SCHEMA NOT IN ('information_schema','pg_catalog')"}
      ORDER BY c.TABLE_SCHEMA,c.TABLE_NAME,c.ORDINAL_POSITION`,
      mysql ? [this.input.database] : [],
    );
    const objects = new Map<string, MigrationObject>();
    for (const row of rows) {
      const id = JSON.stringify([row.schema, row.table]);
      if (!objects.has(id))
        objects.set(id, {
          id,
          schema: String(row.schema),
          name: String(row.table),
          format: 'rows',
          columns: [],
        });
      objects.get(id)!.columns.push(columnFromMetadata({ ...row, engine }));
    }
    if (objects.size > 1000)
      throw new MigrationError(
        'More than 1000 source tables; narrow the database before migrating',
      );
    return [...objects.values()];
  }
  private async sqliteObjects(): Promise<MigrationObject[]> {
    const tables = await this.db.query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    );
    if (tables.length > 1000)
      throw new MigrationError(
        'More than 1000 source tables; narrow the database before migrating',
      );
    const objects: MigrationObject[] = [];
    for (const { name } of tables) {
      const table = String(name);
      const columns: MigrationColumn[] = [];
      const info = await this.db.query(
        'SELECT name, type, "notnull" AS required, pk FROM pragma_table_xinfo(?) WHERE hidden IN (0, 2, 3) ORDER BY cid',
        [table],
      );
      for (const row of info) {
        const column = String(row.name);
        const declared = typeof row.type === 'string' ? row.type : '';
        const kind =
          sqliteKind(declared) ?? (await this.sampledKind(table, column));
        const result: MigrationColumn = {
          name: column,
          kind,
          nullable: String(row.required) === '0',
        };
        if (String(row.pk) !== '0') result.primaryKey = true;
        if (kind === 'integer') result.precision = 19;
        const size = /\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(declared);
        if (kind === 'decimal' && size) {
          result.precision = Number(size[1]);
          result.scale = Number(size[2] ?? 0);
        }
        columns.push(result);
      }
      objects.push({
        id: JSON.stringify(['main', table]),
        schema: 'main',
        name: table,
        format: 'rows',
        columns,
      });
    }
    return objects;
  }
  /** A column with no declared type: the storage classes of up to 1000 values decide; mixed means text. */
  private async sampledKind(
    table: string,
    column: string,
  ): Promise<MigrationColumn['kind']> {
    const name = identifier(column, 'sqlite');
    const rows = await this.db.query(
      'SELECT DISTINCT typeof(' +
        name +
        ') AS storage FROM (SELECT ' +
        name +
        ' FROM ' +
        identifier(table, 'sqlite') +
        ' WHERE ' +
        name +
        ' IS NOT NULL LIMIT 1000)',
    );
    const kinds = new Set(rows.map((row) => String(row.storage)));
    if (kinds.size === 1 && kinds.has('integer')) return 'integer';
    if (kinds.size && [...kinds].every((k) => k === 'integer' || k === 'real'))
      return 'float';
    if (kinds.size === 1 && kinds.has('blob')) return 'binary';
    return 'text';
  }
  async *read(object: MigrationObject, signal: AbortSignal) {
    const engine = this.input.engine;
    const columns = object.columns
      .map((column) => {
        const name = identifier(column.name, engine);
        // money output follows lc_monetary. Convert inside PostgreSQL before
        // serializing exact decimal text so currencies and separators never reach INSERT.
        if (engine === 'postgres' && column.kind === 'decimal')
          return 'CAST(CAST(' + name + ' AS numeric) AS text) AS ' + name;
        // Use server text for arrays and custom types so driver parsers cannot round nested numbers.
        if (engine === 'postgres' && column.kind === 'text')
          return 'CAST(' + name + ' AS text) AS ' + name;
        // SQL Server's driver turns exact decimals into Numbers. Convert on the server instead.
        if (
          engine === 'mssql' &&
          ['decimal', 'integer', 'date', 'datetime'].includes(column.kind)
        )
          return (
            'CONVERT(nvarchar(max),' +
            name +
            (['date', 'datetime'].includes(column.kind)
              ? ',127'
              : column.kind === 'decimal'
                ? ',2'
                : '') +
            ') AS ' +
            name
          );
        return name;
      })
      .join(',');
    const table =
      identifier(object.schema, engine) + '.' + identifier(object.name, engine);
    for await (const row of this.db.rows(
      'SELECT ' + columns + ' FROM ' + table,
      signal,
    )) {
      const normalized = Object.create(null) as Row;
      for (const column of object.columns) {
        if (!Object.hasOwn(row, column.name) || row[column.name] === undefined)
          throw new MigrationError('A source row is missing a planned column.');
        let value = row[column.name];
        // SQLite stores by value, not by declaration: a REAL in a decimal or text column
        // becomes its shortest exact text (CAST AS TEXT would keep only 15 digits).
        if (
          engine === 'sqlite' &&
          typeof value === 'number' &&
          ['decimal', 'text', 'date', 'datetime', 'json'].includes(column.kind)
        )
          value = String(value);
        if (
          column.kind === 'integer' &&
          typeof value === 'number' &&
          !Number.isSafeInteger(value)
        )
          throw new MigrationError(
            'The source driver returned an integer with unsafe precision.',
          );
        if (column.kind === 'decimal' && typeof value === 'number')
          throw new MigrationError(
            'The source driver returned a decimal without exact precision.',
          );
        if (value instanceof Date) value = value.toISOString();
        if (
          column.kind === 'json' &&
          value !== null &&
          typeof value !== 'string'
        )
          throw new MigrationError(
            'The source driver did not return exact JSON text.',
          );
        if (column.kind === 'boolean' && value !== null) {
          if (
            ![true, false, 1, 0, '1', '0'].includes(
              value as boolean | number | string,
            )
          )
            throw new MigrationError(
              'The source returned an invalid boolean representation.',
            );
          value = value === true || value === 1 || value === '1';
        }
        if (
          column.kind === 'text' &&
          value !== null &&
          typeof value === 'object' &&
          !Buffer.isBuffer(value)
        )
          value = JSON.stringify(value);
        normalized[column.name] = value;
      }
      yield normalized;
    }
  }
  close() {
    return this.db.close();
  }
}
export class SqlTarget implements Target {
  private began = false;
  private committed = false;
  private commitStarted = false;
  constructor(
    private readonly db: SqlConnection,
    private readonly input: MigrationConnection,
  ) {}
  version() {
    return sqlVersion(this.db, this.input);
  }
  async check(objects: PlannedObject[]) {
    const engine = this.input.engine;
    for (const object of objects) {
      for (const column of object.columns) {
        identifier(column.name, engine);
        sqlType(column, engine);
      }
      const schema = object.targetSchema || this.input.database;
      const markers =
        engine === 'mysql' || engine === 'sqlite'
          ? ['?', '?']
          : engine === 'postgres'
            ? ['$1', '$2']
            : ['@p0', '@p1'];
      const rows = await this.db.query(
        engine === 'sqlite'
          ? "SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND ? = ? COLLATE NOCASE AND name = ? COLLATE NOCASE"
          : 'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=' +
              markers[0] +
              ' AND TABLE_NAME=' +
              markers[1],
        engine === 'sqlite'
          ? [1, 1, object.targetName]
          : [schema, object.targetName],
      );
      if (rows.length)
        throw new MigrationError(
          'Destination object already exists: ' +
            object.targetName +
            '. Choose another name.',
        );
    }
  }
  async begin(objects: PlannedObject[]) {
    if (this.input.engine === 'mysql')
      await this.db.query(
        "SET SESSION sql_mode='STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'",
      );
    if (this.input.engine !== 'mysql') {
      await this.db.query('BEGIN');
      this.began = true;
    }
    for (const object of objects) {
      const columns = object.columns
        .map(
          (column) =>
            identifier(column.name, this.input.engine) +
            ' ' +
            sqlType(column, this.input.engine) +
            (column.nullable ? ' NULL' : ' NOT NULL'),
        )
        .join(',');
      const keys = object.columns.filter((column) => column.primaryKey);
      const primaryKey =
        this.input.engine === 'sqlite' && keys.length
          ? ',PRIMARY KEY (' +
            keys.map((key) => identifier(key.name, 'sqlite')).join(',') +
            ')'
          : '';
      await this.db.query(
        'CREATE TABLE ' +
          qualified(object, this.input.engine) +
          ' (' +
          columns +
          primaryKey +
          ')' +
          (this.input.engine === 'mysql'
            ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
            : ''),
      );
    }
    if (this.input.engine === 'mysql') {
      await this.db.query('BEGIN');
      this.began = true;
    }
  }
  async write(object: PlannedObject, row: Row): Promise<boolean> {
    const engine = this.input.engine;
    const values = object.columns.map((column) => {
      const value = row[column.name] ?? null;
      if (
        value === null ||
        Buffer.isBuffer(value) ||
        typeof value === 'boolean'
      )
        return value;
      if (column.kind === 'json' && typeof value !== 'string')
        return JSON.stringify(value);
      if (value instanceof Date) return value.toISOString();
      return scalarText(value);
    });
    const markers = values.map((_, i) =>
      engine === 'mysql' || engine === 'sqlite'
        ? '?'
        : engine === 'postgres'
          ? '$' + (i + 1)
          : '@p' + i,
    );
    await this.db.insert(
      'INSERT INTO ' +
        qualified(object, engine) +
        ' (' +
        object.columns
          .map((column) => identifier(column.name, engine))
          .join(',') +
        ') VALUES (' +
        markers.join(',') +
        ')',
      values,
    );
    return true;
  }
  async verify(object: PlannedObject, expectedRows: number) {
    const engine = this.input.engine;
    const count =
      engine === 'mssql' ? 'CONVERT(varchar(20), COUNT_BIG(*))' : 'COUNT(*)';
    const rows = await this.db.query(
      'SELECT ' +
        count +
        ' AS migration_count FROM ' +
        qualified(object, engine),
      [],
      true,
    );
    if (String(rows[0]?.migration_count) !== String(expectedRows))
      throw new MigrationError(
        'Destination row count does not match the source.',
      );
  }
  async commit() {
    this.commitStarted = true;
    await this.db.query('COMMIT', [], true);
    this.committed = true;
    this.began = false;
  }
  async rollback(): Promise<boolean> {
    if (this.committed) return false;
    if (this.commitStarted)
      throw new MigrationError('Commit outcome cannot be confirmed');
    if (this.began) {
      await this.db.query('ROLLBACK');
      this.began = false;
    }
    return true;
  }
  close() {
    return this.db.close();
  }
}
