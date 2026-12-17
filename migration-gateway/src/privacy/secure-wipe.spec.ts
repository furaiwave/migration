import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Each test gets its own temporary root: the modules read DBF_SESSION_DIR when they load, and the
 * default root is shared with other test files running in parallel.
 */
function load(root: string) {
  process.env.DBF_SESSION_DIR = root;
  let wipe!: typeof import('./secure-wipe');
  let sessions!: typeof import('../dbf/dbf-session.service');
  let native!: typeof import('../dbf/native-connector.service');
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    wipe = require('./secure-wipe') as typeof wipe;
    sessions = require('../dbf/dbf-session.service') as typeof sessions;
    native = require('../dbf/native-connector.service') as typeof native;
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  return { wipe, sessions, native };
}

const roots: string[] = [];
function freshRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-privacy-'));
  roots.push(root);
  return root;
}
afterAll(() => {
  delete process.env.DBF_SESSION_DIR;
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const SESSION = '11111111-2222-4333-8444-555555555555';

describe('secure wipe', () => {
  it('overwrites and deletes owned entries in Node and keeps the marker', async () => {
    const root = freshRoot();
    const { wipe } = load(root);
    wipe.ensureTempRoot();
    const tables = path.join(root, SESSION, 'tables');
    fs.mkdirSync(tables, { recursive: true });
    fs.writeFileSync(path.join(tables, '0.dbf'), Buffer.alloc(3_000_000, 7));
    fs.writeFileSync(path.join(tables, '0.memo'), 'secret');

    const summary = await wipe.wipePaths([path.join(root, SESSION)]);
    expect(summary).toEqual({
      engine: 'node',
      files: 2,
      bytes: 3_000_006,
      failed: 0,
    });
    expect(fs.existsSync(path.join(root, SESSION))).toBe(false);
    expect(fs.existsSync(path.join(root, wipe.WIPE_MARKER))).toBe(true);
  });

  it('never touches paths outside the temporary root, the marker, or foreign files', async () => {
    const root = freshRoot();
    const outside = freshRoot();
    const { wipe } = load(root);
    wipe.ensureTempRoot();
    fs.writeFileSync(path.join(outside, 'keep.dbf'), 'keep');
    fs.writeFileSync(path.join(root, 'user-notes.txt'), 'not ours');
    fs.mkdirSync(path.join(root, SESSION));

    await wipe.wipePaths([
      path.join(outside, 'keep.dbf'),
      path.join(root, wipe.WIPE_MARKER),
      path.join(root, SESSION, '..', '..', path.basename(outside), 'keep.dbf'),
    ]);
    expect(fs.readFileSync(path.join(outside, 'keep.dbf'), 'utf8')).toBe(
      'keep',
    );
    expect(fs.existsSync(path.join(root, wipe.WIPE_MARKER))).toBe(true);

    // Startup and shutdown only wipe names this app creates.
    expect(wipe.ownedEntries().map((p) => path.basename(p))).toEqual([SESSION]);
  });

  it('removes links without following them', async () => {
    const root = freshRoot();
    const outside = freshRoot();
    const { wipe } = load(root);
    wipe.ensureTempRoot();
    fs.writeFileSync(path.join(outside, 'keep.dbf'), 'keep');
    const link = path.join(root, SESSION);
    try {
      fs.symlinkSync(outside, link, 'junction');
    } catch {
      return; // No permission to create links here.
    }
    await wipe.wipePaths([link]);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(outside, 'keep.dbf'), 'utf8')).toBe(
      'keep',
    );
  });

  it('uses the Rust connector when it is built and checks what it reports', async () => {
    const root = freshRoot();
    const { wipe } = load(root);
    wipe.ensureTempRoot();
    const dir = path.join(root, SESSION);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.dbf'), 'abc');
    const calls: [string, string[]][] = [];
    const native = {
      available: true,
      wipe: (r: string, targets: string[]) => {
        calls.push([r, targets]);
        fs.rmSync(dir, { recursive: true });
        return Promise.resolve({
          connector: 'rust' as const,
          operation: 'wipe' as const,
          files: 1,
          bytes: 3,
          failed: 0,
        });
      },
    };
    const summary = await wipe.wipePaths([dir], native);
    expect(summary).toEqual({ engine: 'rust', files: 1, bytes: 3, failed: 0 });
    expect(calls).toEqual([[path.resolve(root), [path.resolve(dir)]]]);
  });

  it('falls back to Node when the connector fails', async () => {
    const root = freshRoot();
    const { wipe } = load(root);
    wipe.ensureTempRoot();
    const dir = path.join(root, SESSION);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.dbf'), 'abc');
    const summary = await wipe.wipePaths([dir], {
      available: true,
      wipe: () => Promise.reject(new Error('busy')),
    });
    expect(summary.engine).toBe('node');
    expect(summary.files).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
  });

  const rustBinary = path.resolve(
    __dirname,
    '../../../native/db-connector/target/release',
    process.platform === 'win32' ? 'db-connector.exe' : 'db-connector',
  );
  (fs.existsSync(rustBinary) ? it : it.skip)(
    'the real Rust connector overwrites and deletes inside the marked root',
    async () => {
      const root = freshRoot();
      process.env.DBF_CONNECTOR_BIN = rustBinary;
      const { wipe, native } = load(root);
      delete process.env.DBF_CONNECTOR_BIN;
      wipe.ensureTempRoot();
      const dir = path.join(root, SESSION);
      fs.mkdirSync(path.join(dir, 'tables'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tables', '0.dbf'),
        Buffer.alloc(2_500_000, 1),
      );
      const connector = new native.NativeConnectorService();
      expect(connector.available).toBe(true);
      const summary = await wipe.wipePaths([dir], connector);
      expect(summary).toEqual({
        engine: 'rust',
        files: 1,
        bytes: 2_500_000,
        failed: 0,
      });
      expect(fs.existsSync(dir)).toBe(false);
      // Without the marker the connector refuses.
      fs.rmSync(path.join(root, wipe.WIPE_MARKER));
      fs.mkdirSync(dir);
      await expect(connector.wipe(path.resolve(root), [dir])).rejects.toThrow(
        /temporary folder/,
      );
    },
  );
});

describe('session lifecycle', () => {
  const sources = (root: string, name: string) => {
    const staged = path.join(root, '.uploads');
    fs.mkdirSync(staged, { recursive: true });
    const file = path.join(staged, `${name}.upload`);
    fs.writeFileSync(file, 'table bytes');
    return new Map([
      [
        'T.DBF',
        {
          dbf: { path: file, length: 11 },
          memo: null,
          index: null,
        },
      ],
    ]) as never;
  };
  const files = () => new Map() as never;

  it('keeps nothing across restarts: leftovers are wiped at startup', async () => {
    const root = freshRoot();
    const { sessions, wipe } = load(root);
    wipe.ensureTempRoot();
    fs.mkdirSync(path.join(root, SESSION));
    fs.writeFileSync(path.join(root, SESSION, 'session.json'), '{}');
    fs.mkdirSync(path.join(root, '.uploads'));
    fs.writeFileSync(path.join(root, '.uploads', `${SESSION}.upload`), 'x');
    const service = new sessions.DbfSessionService();
    service.onModuleInit();
    await service.onApplicationShutdown();
    expect(fs.existsSync(path.join(root, SESSION))).toBe(false);
    expect(fs.readdirSync(path.join(root, '.uploads'))).toEqual([]);
    expect(() => service.getSession(SESSION as never)).toThrow(/not found/);
  });

  it('a new upload, closing the page and "Clear data" wipe sessions; an import blocks clearing', async () => {
    const root = freshRoot();
    const { sessions } = load(root);
    const service = new sessions.DbfSessionService();
    service.onModuleInit();
    const first = service.createSession(
      files(),
      sources(root, 'a'.repeat(8) + '-0000-4000-8000-000000000001'),
      20,
    );
    expect(fs.existsSync(path.join(root, first.id))).toBe(true);

    const second = service.createSession(
      files(),
      sources(root, 'b'.repeat(8) + '-0000-4000-8000-000000000002'),
      20,
    );
    expect(() => service.getSession(first.id)).toThrow(/not found/);

    const release = service.retainSession(second.id);
    service.closeSession(second.id);
    expect(service.getSession(second.id)).toBe(second);
    await expect(service.clearAll()).rejects.toThrow(/import/);
    release();

    service.closeSession(second.id);
    expect(() => service.getSession(second.id)).toThrow(/not found/);
    const third = service.createSession(
      files(),
      sources(root, 'c'.repeat(8) + '-0000-4000-8000-000000000003'),
      20,
    );
    const cleared = await service.clearAll();
    expect(cleared.sessions).toBe(1);
    expect(() => service.getSession(third.id)).toThrow(/not found/);
    await service.onApplicationShutdown();
    const left = fs.readdirSync(root).filter((name) => !name.startsWith('.'));
    expect(left).toEqual([]);
  });
});
