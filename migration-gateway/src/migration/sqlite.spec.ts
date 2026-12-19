import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSqliteFiles } from '../sqlite-files';
import { sqlType } from './model';
import { connectSql } from './sql';
import { MigrationConnectors } from './connectors';
import { MigrationService, validateConnection } from './migration.service';
import type {
  MigrationConnection,
  MigrationPlanRequest,
} from './migration.types';

const dir = mkdtempSync(join(tmpdir(), 'migration-sqlite-'));
const grants = new Map<string, { path: string; create: boolean }>();
let next = 0;
function grant(name: string, create = false) {
  const token = 'sqlite-' + (++next).toString(16).padStart(32, '0');
  grants.set(token, { path: join(dir, name), create });
  return token;
}
const sqlite = (file: string): MigrationConnection => ({
  engine: 'sqlite',
  database: 'main',
  file,
});

function sourceFile(name: string) {
  const db = new DatabaseSync(join(dir, name));
  db.exec(`CREATE TABLE items (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, price DECIMAL(30,3), big BIGINT,
      ok BOOLEAN, born DATE, seen DATETIME, meta JSON, ratio REAL, picture BLOB, mixed);
    INSERT INTO items VALUES
      (1, 'тест ✓', 0.1 + 0.2, 9223372036854775807, 1, '2024-02-29', '2024-02-29 13:45:00.123', '{"a":[1,2]}', 0.5, x'00ff10', 7),
      (2, 'b', '-0.001', -9223372036854775808, 0, NULL, NULL, NULL, NULL, NULL, 'text after a number'),
      (4, 'd', 7, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1.5),
      (3, 'c', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);`);
  db.close();
  return grant(name);
}

async function migrate(
  request: MigrationPlanRequest,
  service: MigrationService,
) {
  const plan = await service.prepare(request);
  const job = service.start(plan.id);
  for (let i = 0; i < 200; i++) {
    const status = service.status(job.id);
    if (status.state !== 'running') return { plan, status };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('migration did not finish');
}

describe('SQLite as a migration source and destination', () => {
  let service: MigrationService;
  beforeEach(() => {
    setSqliteFiles({ resolve: (token) => grants.get(token) ?? null });
    service = new MigrationService(new MigrationConnectors());
  });
  afterEach(async () => {
    setSqliteFiles(null);
    await service.onModuleDestroy();
  });

  it('lists tables with their kinds, sampling columns that declare no type', async () => {
    const { objects } = await service.catalog(
      sqlite(sourceFile('catalog.sqlite')),
    );
    const items = objects.find((o) => o.name === 'items')!;
    expect(items.schema).toBe('main');
    expect(
      Object.fromEntries(items.columns.map((c) => [c.name, c.kind])),
    ).toEqual({
      id: 'integer',
      name: 'text',
      price: 'decimal',
      big: 'integer',
      ok: 'boolean',
      born: 'date',
      seen: 'datetime',
      meta: 'json',
      ratio: 'float',
      picture: 'binary',
      mixed: 'text',
    });
    expect(items.columns.find((c) => c.name === 'id')!.primaryKey).toBe(true);
    expect(items.columns.find((c) => c.name === 'name')!.nullable).toBe(false);
  });

  it('copies every kind of value exactly into a new SQLite file', async () => {
    const from = sourceFile('source.sqlite');
    const to = grant('copy.sqlite', true);
    const { objects } = await service.catalog(sqlite(from));
    const { status } = await migrate(
      {
        source: sqlite(from),
        target: sqlite(to),
        objects: [{ sourceId: objects[0].id, targetName: 'items_copy' }],
      },
      service,
    );
    expect(status.error).toBeUndefined();
    expect(status).toMatchObject({ state: 'done', written: 4 });
    const db = new DatabaseSync(join(dir, 'copy.sqlite'));
    db.prepare('SELECT 1').setReadBigInts(true);
    const read = db.prepare('SELECT * FROM items_copy ORDER BY id');
    read.setReadBigInts(true);
    const rows = read.all();
    expect(rows[0]).toMatchObject({
      name: 'тест ✓',
      price: '0.30000000000000004',
      big: 9223372036854775807n,
      ok: 1n,
      born: '2024-02-29',
      seen: '2024-02-29 13:45:00.123',
      meta: '{"a":[1,2]}',
      ratio: 0.5,
      mixed: '7',
    });
    expect(Buffer.from(rows[0].picture as Uint8Array).toString('hex')).toBe(
      '00ff10',
    );
    expect(rows[1]).toMatchObject({
      price: '-0.001',
      big: -9223372036854775808n,
      ok: 0n,
      mixed: 'text after a number',
    });
    expect(rows[2]).toMatchObject({ price: null, big: null, picture: null });
    expect(rows[3]).toMatchObject({ price: '7', mixed: '1.5' });
    const ddl = db
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'items_copy'")
      .get() as { sql: string };
    expect(ddl.sql).toMatch(/PRIMARY KEY \("id"\)/);
    db.close();
  });

  it('refuses to overwrite a table that already exists in the destination', async () => {
    const from = sourceFile('source-2.sqlite');
    const existing = sourceFile('existing.sqlite');
    const { objects } = await service.catalog(sqlite(from));
    await expect(
      service.prepare({
        source: sqlite(from),
        target: sqlite(existing),
        objects: [{ sourceId: objects[0].id, targetName: 'items' }],
      }),
    ).rejects.toThrow(
      'Destination object already exists: items. Choose another name.',
    );
  });

  it('refuses the same file as source and destination', async () => {
    const from = sourceFile('same.sqlite');
    const again = grant('SAME.sqlite'.toLowerCase());
    for (const target of [from, again])
      await expect(
        service.prepare({
          source: sqlite(from),
          target: sqlite(target),
          objects: [{ sourceId: 'x', targetName: 'copy' }],
        }),
      ).rejects.toThrow('Choose a different destination file');
  });

  it('offers no version upgrade for SQLite files', async () => {
    const from = sourceFile('source-3.sqlite');
    await expect(
      service.prepare({
        mode: 'upgrade',
        source: sqlite(from),
        target: sqlite(grant('up.sqlite', true)),
        objects: [{ sourceId: 'x', targetName: 'y' }],
      }),
    ).rejects.toThrow('Version upgrade is not available for SQLite files');
  });

  it('validates the file token instead of host and user', () => {
    expect(() =>
      validateConnection(sqlite(sourceFile('valid.sqlite'))),
    ).not.toThrow();
    expect(() =>
      validateConnection(sqlite('sqlite-' + 'e'.repeat(32))),
    ).toThrow('Invalid SQLite file');
    expect(existsSync(join(dir, 'up.sqlite'))).toBe(false);
  });
  it('keeps integers wider than 64 bits (MySQL BIGINT UNSIGNED) as exact text', () => {
    expect(
      sqlType(
        { name: 'u', kind: 'integer', nullable: true, precision: 20, scale: 0 },
        'sqlite',
      ),
    ).toBe('TEXT');
    expect(
      sqlType(
        { name: 'i', kind: 'integer', nullable: true, precision: 19, scale: 0 },
        'sqlite',
      ),
    ).toBe('INTEGER');
  });
  it('lets the event loop run while reading a large table (the gateway shares the desktop main process)', async () => {
    const name = 'large.sqlite';
    const db = new DatabaseSync(join(dir, name));
    db.exec(
      'CREATE TABLE t (x INTEGER); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) INSERT INTO t SELECT i FROM n;',
    );
    db.close();
    const connection = await connectSql(sqlite(grant(name)));
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    let rows = 0;
    for await (const row of connection.rows(
      'SELECT x FROM t',
      new AbortController().signal,
    ))
      if (row) rows++;
    clearInterval(timer);
    await connection.close();
    expect(rows).toBe(200000);
    expect(ticks).toBeGreaterThan(0);
  });
});
