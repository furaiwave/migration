import type { Server } from 'http';
import { mkdtempSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { setDbfFiles } from '../dbf-files';
import { DbfEditController } from './dbf-edit.controller';
import { ascii, right, writeTable } from './dbf-edit.fixture-spec';
import { NativeConnectorService } from './native-connector.service';

describe('DBF editing API', () => {
  let app: INestApplication<Server>;
  const token = 'dbf-' + 'e'.repeat(32);
  let path: string;
  let backups: string;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [DbfEditController],
      providers: [NativeConnectorService],
    }).compile();
    app = module.createNestApplication<INestApplication<Server>>();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });
  beforeEach(() => {
    path = writeTable('SHOP.DBF', {
      codePage: 0x65,
      fields: [
        { name: 'NAME', type: 'C', length: 10 },
        { name: 'PRICE', type: 'N', length: 8, decimals: 2 },
      ],
      records: [[ascii('Tea'), right('3.50', 8)]],
    });
    setDbfFiles(
      { resolve: (t) => (t === token ? { path } : null) },
      (backups = join(mkdtempSync(join(tmpdir(), 'dbf-api-')), 'b')),
    );
  });
  afterEach(() => setDbfFiles(null));
  afterAll(() => app.close());
  interface Reply {
    status: number;
    body: {
      message?: unknown;
      rows: {
        recno: number;
        version: string;
        values: Record<string, string>;
      }[];
      values: Record<string, string>;
      version: string;
      deleted: boolean;
    };
  }
  const post = async (route: string, body: object): Promise<Reply> => {
    const res = await request(app.getHttpServer())
      .post('/dbf/edit/' + route)
      .send(body);
    return { status: res.status, body: res.body as Reply['body'] };
  };

  it('refuses editing in the web deployment', async () => {
    setDbfFiles(null);
    const res = await post('open', { file: token });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      'DBF editing is available in the desktop app',
    );
  });

  it('opens, lists, edits, adds and deletes records', async () => {
    const open = await post('open', { file: token });
    expect(open.status).toBe(201);
    expect(open.body).toMatchObject({
      name: 'SHOP.DBF',
      encoding: 'cp866',
      recordCount: 1,
      canAppend: true,
    });
    expect(JSON.stringify(open.body)).not.toContain(path);
    const rows = await post('rows', {
      file: token,
      offset: 0,
      limit: 50,
      search: '',
      deleted: 'all',
    });
    expect(rows.body.rows[0]).toMatchObject({
      recno: 1,
      values: { NAME: 'Tea', PRICE: '3.50' },
    });
    const updated = await post('update', {
      file: token,
      recno: 1,
      version: rows.body.rows[0].version,
      values: { PRICE: '4' },
    });
    expect(updated.body.values.PRICE).toBe('4.00');
    const stale = await post('update', {
      file: token,
      recno: 1,
      version: rows.body.rows[0].version,
      values: { PRICE: '5' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.message).toBe(
      'The record was changed by another program. Reload it.',
    );
    const added = await post('append', {
      file: token,
      values: { NAME: 'Чай' },
    });
    expect(added.body).toMatchObject({
      recno: 2,
      values: { NAME: 'Чай', PRICE: '' },
    });
    const deleted = await post('delete', {
      file: token,
      recno: 2,
      version: added.body.version,
      deleted: true,
    });
    expect(deleted.body.deleted).toBe(true);
  });

  it('backs the table up again after it is opened again', async () => {
    const save = async (price: string) => {
      const [row] = (
        await post('rows', {
          file: token,
          offset: 0,
          limit: 10,
          deleted: 'all',
        })
      ).body.rows;
      expect(
        (
          await post('update', {
            file: token,
            recno: 1,
            version: row.version,
            values: { PRICE: price },
          })
        ).status,
      ).toBe(201);
    };
    await post('open', { file: token });
    await save('4');
    await save('5');
    expect(readdirSync(backups)).toHaveLength(1);
    await post('open', { file: token });
    await save('6');
    expect(readdirSync(backups)).toHaveLength(2);
  });

  it('lists a granted folder and edits its tables by name', async () => {
    const folder = 'dbfdir-' + 'f'.repeat(32);
    setDbfFiles(
      {
        resolve: () => null,
        resolveFolder: (t) => (t === folder ? { path: dirname(path) } : null),
      },
      backups,
    );
    const listing = await post('folder', { folder });
    expect(listing.status).toBe(201);
    const tables = (listing.body as unknown as { tables: { name: string }[] })
      .tables;
    expect(tables.map((t) => t.name)).toContain('SHOP.DBF');
    expect(JSON.stringify(listing.body)).not.toContain(dirname(path));
    const table = { folder, table: 'SHOP.DBF' };
    expect((await post('open', table)).body).toMatchObject({
      name: 'SHOP.DBF',
      recordCount: 1,
    });
    const [row] = (
      await post('rows', { ...table, offset: 0, limit: 10, deleted: 'all' })
    ).body.rows;
    const saved = await post('update', {
      ...table,
      recno: 1,
      version: row.version,
      values: { PRICE: '7' },
    });
    expect(saved.body.values.PRICE).toBe('7.00');
    expect((await post('open', { folder, table: '../SHOP.DBF' })).status).toBe(
      400,
    );
    expect(
      (await post('folder', { folder: 'dbfdir-' + '0'.repeat(32) })).body
        .message,
    ).toBe('Invalid DBF folder');
    expect((await post('folder', { folder: 'C:/' })).status).toBe(400);
  });

  it('validates requests', async () => {
    const cases: [string, object, string | RegExp][] = [
      ['open', { file: 'C:/x.dbf' }, /file/],
      ['open', { file: token, path: 'x' }, /should not exist/],
      [
        'update',
        { file: token, recno: 1, version: 'x', values: { PRICE: 4 } },
        'Values must be text',
      ],
      ['update', { file: token, recno: 0, version: 'x', values: {} }, /recno/],
      [
        'rows',
        { file: token, offset: 0, limit: 5000, search: '', deleted: 'all' },
        /limit/,
      ],
      [
        'rows',
        { file: token, offset: 0, limit: 5, search: '', deleted: 'gone' },
        /deleted/,
      ],
      [
        'open',
        { file: token, encoding: 'klingon' },
        'Unsupported encoding: klingon',
      ],
    ];
    for (const [route, body, message] of cases) {
      const res = await post(route, body);
      expect([route, res.status]).toEqual([route, 400]);
      expect(JSON.stringify(res.body.message)).toMatch(
        typeof message === 'string'
          ? new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          : message,
      );
    }
  });
});
