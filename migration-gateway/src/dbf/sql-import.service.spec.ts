import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSqliteFiles } from '../sqlite-files';
import {
  SqlImportService,
  nativeType,
  parameterValue,
  quoteIdentifier,
  type SqlAdapter,
} from './sql-import.service';
import {
  MysqlExportService,
  type DocumentColumn,
  type DocumentSource,
  type DocumentTable,
} from './mysql-export.service';
import { toFileName, toSessionId } from '../types/dbf-relationship.types';
import type { DbfSession } from '../types/dbf-session.types';
import type { SqlDialect, SqlImportOptions } from '../types/sql-import.types';

const column: DocumentColumn = {
  name: 'amount',
  kind: 'number',
  key: null,
  excluded: false,
  nullable: true,
  field: {
    name: 'AMOUNT',
    type: 'N',
    length: 25,
    decimalCount: 2,
  } as DocumentColumn['field'],
};
const options: SqlImportOptions = {
  writeMode: 'replace',
  includeData: true,
  foreignKeys: true,
  indexes: true,
  keepDeleted: false,
  emptyStringsAsNull: true,
  orphansAsNull: true,
  syncDeletes: false,
  overrides: {},
};
const input = {
  host: 'localhost',
  port: 5432,
  user: 'tester',
  password: 'never-log-this',
  database: 'legacy',
  encrypt: true,
  trustServerCertificate: false,
};
const session: DbfSession = {
  id: toSessionId('test-session'),
  createdAt: new Date(),
  files: new Map(),
  sources: new Map(),
  manualRels: [],
  disabledRels: new Set(),
  encodings: new Map(),
  previewRows: 0,
};
function table(values = ['12345678901234567890.12']): DocumentTable {
  return {
    fileName: toFileName('AMOUNTS.DBF'),
    name: 'amounts',
    deletedName: null,
    rowCount: values.length,
    deletedCount: 0,
    encoding: 'utf-8',
    memoFile: null,
    indexFile: null,
    excluded: false,
    skippedFields: [],
    primaryTag: null,
    tags: [],
    dbfFieldNames: ['AMOUNT'],
    columns: [{ ...column }],
    records: function* () {
      for (const [i, v] of values.entries())
        yield { recno: i + 1, values: [v] };
    },
  };
}
function setup(t = table()) {
  const source: DocumentSource = {
    tables: [t],
    links: [],
    foreignKeys: [],
    quality: [],
    warnings: [],
  };
  const exporter = new MysqlExportService();
  jest.spyOn(exporter, 'documentSource').mockReturnValue(source);
  const service = new SqlImportService(exporter);
  const statements: { sql: string; values: unknown[] }[] = [];
  const db: SqlAdapter = {
    query: jest.fn((sql, params = []) => {
      statements.push({ sql, values: params.map((p) => p.value) });
      if (sql.includes('COUNT(*)') || sql.includes('COUNT_BIG(*)'))
        return Promise.resolve([{ n: t.rowCount }]);
      if (sql.includes('AS version'))
        return Promise.resolve([{ version: 'test-server' }]);
      return Promise.resolve([]);
    }),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
  const connect = jest
    .spyOn(
      service as unknown as {
        connect: (d: SqlDialect, c: typeof input) => Promise<SqlAdapter>;
      },
      'connect',
    )
    .mockResolvedValue(db);
  return { service, exporter, db, statements, source, connect };
}
async function finished(
  service: SqlImportService,
  dialect: SqlDialect,
  id: string,
) {
  for (let i = 0; i < 100; i++) {
    const status = service.getStatus(dialect, id);
    if (status.state !== 'running') return status;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Job did not finish');
}
describe('native SQL imports', () => {
  test('postgres replace never runs SQL Server statements', async () => {
    const { service, statements } = setup();
    const { jobId } = await service.startImport(
      session,
      [],
      options,
      'postgres',
      input,
    );
    await finished(service, 'postgres', jobId);
    expect(statements.some((s) => s.sql.includes('sys.foreign_keys'))).toBe(
      false,
    );
  });
  test.each(['postgres', 'mssql'] as const)(
    '%s preserves exact decimals and commits only after verification',
    async (dialect) => {
      const { service, db, statements } = setup();
      const initial = await service.startImport(
        session,
        [],
        options,
        dialect,
        input,
      );
      const result = await finished(service, dialect, initial.jobId);
      expect(result.state).toBe('done');
      expect(db.begin).toHaveBeenCalledTimes(1);
      expect(db.commit).toHaveBeenCalledTimes(1);
      expect(db.rollback).not.toHaveBeenCalled();
      expect(db.close).toHaveBeenCalledTimes(1);
      const insert = statements.find((s) => s.sql.startsWith('INSERT'))!;
      expect(insert.values).toEqual(['12345678901234567890.12']);
      expect(insert.sql).not.toContain('12345678901234567890');
      expect(insert.sql).toContain(dialect === 'postgres' ? '$1' : '@p0');
      expect(result.result?.tables[0].importedRows).toBe(1);
      expect(() =>
        service.getStatus(
          dialect === 'postgres' ? 'mssql' : 'postgres',
          initial.jobId,
        ),
      ).toThrow('Import not found');
    },
  );
  test.each(['postgres', 'mssql'] as const)(
    '%s rolls back on SQL errors and conceals parameters and credentials',
    async (dialect) => {
      const { service, db } = setup();
      const original = db.query;
      db.query = jest.fn(async (sql, params) => {
        if (sql.startsWith('INSERT'))
          throw Object.assign(
            new Error(input.password + ' private source value'),
            { code: 'SQL_FAIL' },
          );
        return original(sql, params);
      });
      const result = await finished(
        service,
        dialect,
        (await service.startImport(session, [], options, dialect, input)).jobId,
      );
      expect(result.state).toBe('failed');
      expect(db.rollback).toHaveBeenCalledTimes(1);
      expect(db.commit).not.toHaveBeenCalled();
      expect(result.error).toContain('rolled back');
      expect(result.error).not.toContain(input.password);
      expect(result.error).not.toContain('private source value');
    },
  );
  test.each(['postgres', 'mssql'] as const)(
    '%s cancellation rolls back rather than committing partial data',
    async (dialect) => {
      const { service, db } = setup();
      const initial = await service.startImport(
        session,
        [],
        options,
        dialect,
        input,
      );
      service.cancel(dialect, initial.jobId);
      const result = await finished(service, dialect, initial.jobId);
      expect(result.state).toBe('cancelled');
      expect(db.rollback).toHaveBeenCalledTimes(1);
      expect(db.commit).not.toHaveBeenCalled();
    },
  );
  test.each(['postgres', 'mssql'] as const)(
    '%s never claims rollback after an uncertain commit',
    async (dialect) => {
      const { service, db } = setup();
      db.commit = jest.fn(() =>
        Promise.reject(new Error('commit acknowledgement lost')),
      );
      const initial = await service.startImport(
        session,
        [],
        options,
        dialect,
        input,
      );
      const result = await finished(service, dialect, initial.jobId);
      expect(result.state).toBe('failed');
      expect(result.error).toContain('Commit outcome could not be confirmed');
      expect(result.error).not.toContain('All import changes were rolled back');
      expect(db.rollback).toHaveBeenCalled();
      expect(db.close).toHaveBeenCalled();
    },
  );
  test.each(['postgres', 'mssql'] as const)(
    '%s handles a null driver rejection without leaving the job running',
    async (dialect) => {
      const { service, db } = setup();
      const original = db.query;
      db.query = jest.fn((sql, params) =>
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Reproduce a malformed driver rejection.
        sql.startsWith('INSERT') ? Promise.reject(null) : original(sql, params),
      );
      const initial = await service.startImport(
        session,
        [],
        options,
        dialect,
        input,
      );
      const result = await finished(service, dialect, initial.jobId);
      expect(result.state).toBe('failed');
      expect(result.error).toContain('All import changes were rolled back');
      expect(db.rollback).toHaveBeenCalledTimes(1);
      expect(db.close).toHaveBeenCalledTimes(1);
    },
  );
  test('append preserves existing tables and does not modify their constraints', async () => {
    const { service, db, statements } = setup();
    const original = db.query;
    db.query = jest.fn(async (sql, params) =>
      sql.includes('information_schema.tables')
        ? [{ present: 1 }]
        : original(sql, params),
    );
    expect(
      (
        await finished(
          service,
          'postgres',
          (
            await service.startImport(
              session,
              [],
              { ...options, writeMode: 'append' },
              'postgres',
              input,
            )
          ).jobId,
        )
      ).state,
    ).toBe('done');
    expect(
      statements.some((s) => /DROP TABLE|CREATE TABLE|ALTER TABLE/.test(s.sql)),
    ).toBe(false);
  });
  test('row count mismatch rolls back before commit', async () => {
    const { service, db } = setup();
    const original = db.query;
    db.query = jest.fn(async (sql, params) =>
      sql.includes('COUNT(*)') || sql.includes('COUNT_BIG(*)')
        ? [{ n: 0 }]
        : original(sql, params),
    );
    expect(
      (
        await finished(
          service,
          'postgres',
          (await service.startImport(session, [], options, 'postgres', input))
            .jobId,
        )
      ).state,
    ).toBe('failed');
    expect(db.commit).not.toHaveBeenCalled();
    expect(db.rollback).toHaveBeenCalled();
  });
  test('preflight rejects precision loss and zero bytes before opening a database', async () => {
    const { service, connect } = setup(table(['9'.repeat(39)]));
    await expect(
      service.startImport(session, [], options, 'mssql', input),
    ).rejects.toThrow('precision');
    expect(connect).not.toHaveBeenCalled();
    const text = { ...column, kind: 'text' as const };
    expect(() => parameterValue('a\0b', text, 'postgres')).toThrow('zero byte');
    expect(parameterValue('1', { ...column, kind: 'bool' }, 'postgres')).toBe(
      true,
    );
    expect(
      parameterValue('ff00', { ...column, kind: 'binary' }, 'mssql'),
    ).toEqual(Buffer.from('ff00', 'hex'));
  });
  test('wide MSSQL inserts respect the 2100 parameter limit', async () => {
    const t = table(Array.from({ length: 100 }, () => '1.00'));
    const columns = Array.from({ length: 40 }, (_, i) => ({
      ...column,
      name: 'c' + i,
    }));
    const wide = {
      ...t,
      columns,
      records: function* () {
        for (let i = 0; i < 100; i++)
          yield { recno: i + 1, values: Array(40).fill('1.00') as string[] };
      },
    };
    const { service, statements } = setup(wide);
    const result = await finished(
      service,
      'mssql',
      (await service.startImport(session, [], options, 'mssql', input)).jobId,
    );
    expect(result.state).toBe('done');
    const inserts = statements.filter((s) => s.sql.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    expect(inserts.every((s) => s.values.length <= 2000)).toBe(true);
    expect(result.progress.rowsDone).toBe(100);
  });
  test('native keys are aligned through numeric relationship chains', () => {
    const a = table();
    const b = {
      ...table(),
      name: 'children',
      columns: [
        {
          ...column,
          kind: 'int32' as const,
          field: { ...column.field, decimalCount: 0 },
        },
      ],
    };
    const { service, source } = setup(a);
    (source.tables as DocumentTable[]).push(b);
    (source.links as unknown[]).push({
      child: { table: b, column: 'amount' },
      parent: { table: a, column: 'amount' },
    });
    const plan = service.prepare(session, [], options, 'mssql').plan;
    expect(plan.tables[0].columns[0].type).toBe('decimal(38,2)');
    expect(plan.tables[1].columns[0].type).toBe('decimal(38,2)');
  });
  test('quotes identifiers and chooses native types', () => {
    expect(quoteIdentifier('a"; DROP TABLE x;--')).toBe(
      '"a""; DROP TABLE x;--"',
    );
    expect(nativeType(column, 'postgres')).toBe('numeric');
    expect(nativeType(column, 'mssql')).toBe('decimal(38,2)');
    expect(nativeType({ ...column, kind: 'memoBinary' }, 'postgres')).toBe(
      'bytea',
    );
  });
});

test.each(['postgres', 'mssql'] as const)(
  '%s shutdown waits for rollback and refuses new imports',
  async (dialect) => {
    const { service, db } = setup();
    const original = db.query;
    let writing = false;
    let release!: (value: Record<string, unknown>[]) => void;
    db.query = jest.fn((sql, params) =>
      sql.startsWith('INSERT')
        ? new Promise<Record<string, unknown>[]>((resolve) => {
            writing = true;
            release = resolve;
          })
        : original(sql, params),
    );
    const job = await service.startImport(session, [], options, dialect, input);
    for (let n = 0; !writing && n < 100; n++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(writing).toBe(true);
    let closed = false;
    const closing = service.onModuleDestroy().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    release([]);
    await closing;
    expect(service.getStatus(dialect, job.jobId).state).toBe('cancelled');
    expect(db.rollback).toHaveBeenCalledTimes(1);
    expect(db.commit).not.toHaveBeenCalled();
    expect(db.close).toHaveBeenCalledTimes(1);
    await expect(
      service.startImport(session, [], options, dialect, input),
    ).rejects.toThrow('stopping');
  },
);
test.each(['postgres', 'mssql'] as const)(
  '%s shutdown during connection setup closes the late connection without writing',
  async (dialect) => {
    const { service, db, connect } = setup();
    let release!: (value: SqlAdapter) => void;
    connect.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const start = service.startImport(session, [], options, dialect, input);
    await service.onModuleDestroy();
    release(db);
    await expect(start).rejects.toThrow('stopping');
    expect(db.begin).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(db.close).toHaveBeenCalledTimes(1);
  },
);

describe('DBF import into a SQLite file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbf-sqlite-'));
  const grants = new Map<string, { path: string; create: boolean }>();
  let next = 0;
  const grant = (name: string, create: boolean) => {
    const token = 'sqlite-' + (++next).toString(16).padStart(32, '0');
    grants.set(token, { path: join(dir, name), create });
    return token;
  };
  const sqlite = (file: string) => ({
    ...input,
    host: '',
    user: '',
    database: '',
    file,
  });
  const col = (
    name: string,
    kind: DocumentColumn['kind'],
    type: string,
    extra: Partial<DocumentColumn> = {},
  ): DocumentColumn => ({
    name,
    kind,
    key: null,
    excluded: false,
    nullable: true,
    field: {
      name: name.toUpperCase(),
      type,
      length: 10,
      decimalCount: type === 'N' ? 2 : 0,
    } as DocumentColumn['field'],
    ...extra,
  });
  function tableOf(
    name: string,
    columns: DocumentColumn[],
    live: (string | null)[][],
    deleted: (string | null)[][] = [],
  ): DocumentTable {
    return {
      ...table(),
      fileName: toFileName(name.toUpperCase() + '.DBF'),
      name,
      deletedName: deleted.length ? name + '_deleted' : null,
      rowCount: live.length,
      deletedCount: deleted.length,
      columns,
      dbfFieldNames: columns.map((c) => c.field.name),
      records: function* (set) {
        const rows = set === 'deleted' ? deleted : live;
        for (const [i, values] of rows.entries())
          yield { recno: i + 1 + (set === 'deleted' ? 100 : 0), values };
      },
    };
  }
  const customers = tableOf(
    'customers',
    [
      col('id', 'int32', 'I', { key: 'PRI', nullable: false }),
      col('name', 'text', 'C'),
      col('notes', 'memoText', 'M'),
      col('active', 'bool', 'L'),
      col('photo', 'memoBinary', 'G'),
    ],
    [
      ['1', 'Ӂ Ꙁ ✓', 'line one\r\nline two', '1', '00ff'],
      ['2', '', null, '0', null],
    ],
  );
  const orders = tableOf(
    'orders',
    [
      col('id', 'int32', 'I', { key: 'PRI', nullable: false }),
      col('customer', 'int32', 'I'),
      col('total', 'currency', 'Y'),
      col('amount', 'number', 'N'),
      col('ratio', 'number', 'F'),
      col('placed', 'date', 'D'),
      col('stamp', 'datetime', 'T'),
    ],
    [
      [
        '10',
        '2',
        '922337203685477.5807',
        '12345678901234567890.12',
        '0.5',
        '2024-02-29',
        '2024-02-29T23:59:59.999',
      ],
    ],
    [['11', '1', '-0.0001', '1.00', null, null, null]],
  );
  function setupSqlite(child = orders) {
    const source: DocumentSource = {
      tables: [child, customers],
      links: [
        {
          child: { table: child, column: 'customer' },
          parent: { table: customers, column: 'id' },
        },
      ],
      foreignKeys: [],
      quality: [],
      warnings: [],
    };
    const exporter = new MysqlExportService();
    jest.spyOn(exporter, 'documentSource').mockReturnValue(source);
    return new SqlImportService(exporter);
  }
  beforeEach(() =>
    setSqliteFiles({ resolve: (token) => grants.get(token) ?? null }),
  );
  afterEach(() => setSqliteFiles(null));

  test('creates the tables in a new file with exact values and inline foreign keys', async () => {
    const service = setupSqlite();
    const token = grant('import.sqlite', true);
    const keep = { ...options, keepDeleted: true };
    const status = await finished(
      service,
      'sqlite',
      (await service.startImport(session, [], keep, 'sqlite', sqlite(token)))
        .jobId,
    );
    expect(status.error).toBeUndefined();
    expect(status.state).toBe('done');
    expect(status.result?.foreignKeysCreated).toBe(1);
    expect(status.result?.serverVersion).toMatch(/^SQLite 3\./);
    expect(status.database).toBe('import.sqlite');
    const db = new DatabaseSync(join(dir, 'import.sqlite'));
    const rows = (sql: string) =>
      db
        .prepare(sql)
        .all()
        .map((r) => ({ ...r }));
    expect(
      rows(
        "SELECT id, name, notes, active, nullif(hex(photo), '') AS photo FROM customers ORDER BY id",
      ),
    ).toEqual([
      {
        id: 1,
        name: 'Ӂ Ꙁ ✓',
        notes: 'line one\r\nline two',
        active: 1,
        photo: '00FF',
      },
      { id: 2, name: '', notes: null, active: 0, photo: null },
    ]);
    expect(
      rows(
        'SELECT total, amount, ratio, placed, stamp, typeof(total) AS t, typeof(amount) AS a FROM orders',
      ),
    ).toEqual([
      {
        total: '922337203685477.5807',
        amount: '12345678901234567890.12',
        ratio: 0.5,
        placed: '2024-02-29',
        stamp: '2024-02-29T23:59:59.999',
        t: 'text',
        a: 'text',
      },
    ]);
    expect(rows('SELECT _dbf_recno, id, total FROM orders_deleted')).toEqual([
      { _dbf_recno: 101, id: 11, total: '-0.0001' },
    ]);
    expect(
      rows(
        'SELECT "table", "from", "to" FROM pragma_foreign_key_list(\'orders\')',
      ),
    ).toEqual([{ table: 'customers', from: 'customer', to: 'id' }]);
    db.close();
  });

  test('a foreign key violation rolls the whole import back', async () => {
    const token = grant('orphan.sqlite', true);
    const orphan = tableOf('orders', orders.columns as DocumentColumn[], [
      ['10', '99', null, null, null, null, null],
    ]);
    const service = setupSqlite(orphan);
    const status = await finished(
      service,
      'sqlite',
      (await service.startImport(session, [], options, 'sqlite', sqlite(token)))
        .jobId,
    );
    expect(status.state).toBe('failed');
    expect(status.error).toContain('All import changes were rolled back');
    const db = new DatabaseSync(join(dir, 'orphan.sqlite'));
    expect(
      db
        .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'")
        .get(),
    ).toEqual({ n: 0 });
    db.close();
  });

  test('an existing file must exist; the browser never reaches SQLite', async () => {
    const service = setupSqlite();
    const missing = grant('missing.sqlite', false);
    await expect(
      service.startImport(session, [], options, 'sqlite', sqlite(missing)),
    ).rejects.toThrow('The SQLite file is missing: missing.sqlite');
    expect(existsSync(join(dir, 'missing.sqlite'))).toBe(false);
    setSqliteFiles(null);
    await expect(
      service.testConnection('sqlite', sqlite(missing)),
    ).rejects.toThrow('SQLite files are available in the desktop app');
  });

  test('replace never removes rows from tables outside the import', async () => {
    const service = setupSqlite();
    const token = grant('cascade.sqlite', true);
    const db = new DatabaseSync(join(dir, 'cascade.sqlite'));
    db.exec(
      'CREATE TABLE customers (id INTEGER PRIMARY KEY); INSERT INTO customers VALUES (1);' +
        'CREATE TABLE notes (customer INTEGER REFERENCES customers(id) ON DELETE CASCADE); INSERT INTO notes VALUES (1);',
    );
    db.close();
    const status = await finished(
      service,
      'sqlite',
      (await service.startImport(session, [], options, 'sqlite', sqlite(token)))
        .jobId,
    );
    expect(status.state).toBe('failed');
    expect(status.error).toContain('All import changes were rolled back');
    const after = new DatabaseSync(join(dir, 'cascade.sqlite'));
    expect(after.prepare('SELECT count(*) AS n FROM notes').get()).toEqual({
      n: 1,
    });
    after.close();
  });

  test('a large import lets the event loop run (the gateway shares the desktop main process)', async () => {
    const big = tableOf(
      'big',
      [col('id', 'int32', 'I')],
      Array.from({ length: 60000 }, (_, i) => [String(i)]),
    );
    const exporter = new MysqlExportService();
    jest.spyOn(exporter, 'documentSource').mockReturnValue({
      tables: [big],
      links: [],
      foreignKeys: [],
      quality: [],
      warnings: [],
    });
    const service = new SqlImportService(exporter);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const { jobId } = await service.startImport(
      session,
      [],
      options,
      'sqlite',
      sqlite(grant('big.sqlite', true)),
    );
    const status = await finished(service, 'sqlite', jobId);
    clearInterval(timer);
    expect(status.state).toBe('done');
    expect(ticks).toBeGreaterThan(0);
  });

  test('maps DBF kinds to SQLite storage classes, decimals as TEXT', () => {
    expect(customers.columns.map((c) => nativeType(c, 'sqlite'))).toEqual([
      'INTEGER',
      'TEXT',
      'TEXT',
      'INTEGER',
      'BLOB',
    ]);
    expect(orders.columns.map((c) => nativeType(c, 'sqlite'))).toEqual([
      'INTEGER',
      'INTEGER',
      'TEXT',
      'TEXT',
      'REAL',
      'TEXT',
      'TEXT',
    ]);
  });
});
