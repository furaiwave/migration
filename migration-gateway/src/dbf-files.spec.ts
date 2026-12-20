import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  dbfBackupRoot,
  dbfFile,
  dbfFolderTables,
  dbfTable,
  setDbfFiles,
} from './dbf-files';

describe('dbfFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbf-files-'));
  const existing = join(dir, 'ORDERS.DBF');
  writeFileSync(existing, '');
  const grants: Record<string, { path: string }> = {
    ['dbf-' + 'a'.repeat(32)]: { path: existing },
    ['dbf-' + 'b'.repeat(32)]: { path: join(dir, 'GONE.DBF') },
  };
  afterEach(() => setDbfFiles(null));

  it('refuses DBF editing outside the desktop app', () => {
    expect(() => dbfFile('dbf-' + 'a'.repeat(32))).toThrow(
      'DBF editing is available in the desktop app',
    );
  });

  it('resolves a granted token to its file and knows the backup folder', () => {
    setDbfFiles({ resolve: (t) => grants[t] ?? null }, join(dir, 'backups'));
    expect(dbfFile('dbf-' + 'a'.repeat(32))).toEqual({ path: existing });
    expect(dbfBackupRoot()).toBe(join(dir, 'backups'));
  });

  it('treats unknown and malformed tokens alike', () => {
    setDbfFiles({ resolve: (t) => grants[t] ?? null }, dir);
    for (const token of [
      'dbf-' + 'c'.repeat(32),
      'dbf-zz',
      existing,
      null,
      7,
      'sqlite-' + 'a'.repeat(32),
    ])
      expect(() => dbfFile(token)).toThrow('Invalid DBF file');
  });

  it('names a missing file without its folder', () => {
    setDbfFiles({ resolve: (t) => grants[t] ?? null }, dir);
    expect(() => dbfFile('dbf-' + 'b'.repeat(32))).toThrow(
      /^The DBF file is missing: GONE\.DBF$/,
    );
  });
});

describe('DBF folders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbf-folder-'));
  const folder = join(dir, 'shop');
  const outside = join(dir, 'OUTSIDE.DBF');
  const folderToken = 'dbfdir-' + 'a'.repeat(32);
  const goneToken = 'dbfdir-' + 'b'.repeat(32);
  /** A dBASE III header with this many records; the rest of the file is irrelevant here. */
  const header = (records: number) => {
    const out = Buffer.alloc(33, 0);
    out[0] = 0x03;
    out.writeUInt32LE(records, 4);
    out.writeUInt16LE(33, 8);
    out[32] = 0x0d;
    return out;
  };
  mkdirSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'ORDERS.DBF'), header(12));
  writeFileSync(join(folder, 'clients.dbf'), header(3));
  writeFileSync(join(folder, 'CLIENTS.FPT'), '');
  writeFileSync(join(folder, 'BROKEN.DBF'), 'no');
  writeFileSync(join(folder, 'NOTES.TXT'), 'x');
  writeFileSync(join(folder, 'sub', 'DEEP.DBF'), header(1));
  writeFileSync(outside, header(1));
  const resolver = {
    resolve: () => null,
    resolveFolder: (t: string) =>
      t === folderToken
        ? { path: folder }
        : t === goneToken
          ? { path: join(dir, 'gone') }
          : null,
  };
  beforeEach(() => setDbfFiles(resolver, join(dir, 'backups')));
  afterEach(() => setDbfFiles(null));

  it('lists the folder tables with their record counts, not other files or subfolders', () => {
    const listing = dbfFolderTables(folderToken);
    expect(listing.name).toBe('shop');
    expect(listing.tables.map((t) => [t.name, t.records, t.memo])).toEqual([
      ['BROKEN.DBF', null, false],
      ['clients.dbf', 3, true],
      ['ORDERS.DBF', 12, false],
    ]);
    expect(listing.tables[2].size).toBe(33);
    expect(typeof listing.tables[2].modified).toBe('string');
  });

  it('opens a table of a granted folder by its name', () => {
    expect(dbfTable({ folder: folderToken, table: 'ORDERS.DBF' })).toEqual({
      path: join(folder, 'ORDERS.DBF'),
    });
    expect(dbfTable({ folder: folderToken, table: 'clients.dbf' }).path).toBe(
      join(folder, 'clients.dbf'),
    );
  });

  it('never reaches outside the folder or past its tables', () => {
    for (const table of [
      '../OUTSIDE.DBF',
      '..\\OUTSIDE.DBF',
      'sub/DEEP.DBF',
      'sub\\DEEP.DBF',
      outside,
      'NOTES.TXT',
      'sub',
      '..',
      '',
      'ORDERS.DBF\0.txt',
      7,
      null,
    ])
      expect(() => dbfTable({ folder: folderToken, table })).toThrow(
        'Invalid DBF table',
      );
  });

  it('refuses a .dbf name that stands for another kind of file', () => {
    const notes = join(folder, 'longer notes.dbfx');
    writeFileSync(notes, header(1));
    const aliases: string[] = [];
    // A link named like a table, where the system lets this process make one.
    try {
      symlinkSync(notes, join(folder, 'LINKED.DBF'));
      aliases.push('LINKED.DBF');
    } catch {
      /* no symlink privilege */
    }
    // A Windows 8.3 short name (LONGER~1.DBF), where the volume makes them.
    if (process.platform === 'win32') {
      const short = execFileSync(
        'cmd',
        ['/d', '/c', `for %I in ("${notes}") do @echo %~nxsI`],
        { encoding: 'utf8' },
      ).trim();
      if (short.toLowerCase().endsWith('.dbf')) aliases.push(short);
    }
    for (const table of aliases)
      expect(() => dbfTable({ folder: folderToken, table })).toThrow(
        'Invalid DBF table',
      );
    if (aliases.length === 0)
      console.warn('No link or short name could be made: alias check skipped');
  });

  it('treats unknown folders, and requests naming both or neither, as invalid', () => {
    for (const body of [
      { folder: 'dbfdir-' + 'c'.repeat(32), table: 'ORDERS.DBF' },
      { folder: 'dbf-' + 'a'.repeat(32), table: 'ORDERS.DBF' },
      { folder: folderToken },
      {},
    ])
      expect(() => dbfTable(body)).toThrow(/^Invalid DBF (file|folder|table)$/);
    expect(() =>
      dbfTable({
        file: 'dbf-' + 'a'.repeat(32),
        folder: folderToken,
        table: 'ORDERS.DBF',
      }),
    ).toThrow('Invalid DBF file');
    expect(() => dbfFolderTables('dbfdir-' + 'c'.repeat(32))).toThrow(
      'Invalid DBF folder',
    );
  });

  it('names a missing folder or table without the path', () => {
    expect(() => dbfFolderTables(goneToken)).toThrow(
      /^The DBF folder is missing: gone$/,
    );
    expect(() => dbfTable({ folder: folderToken, table: 'GONE.DBF' })).toThrow(
      /^The DBF file is missing: GONE\.DBF$/,
    );
  });

  it('refuses folders where the desktop resolver does not know them', () => {
    setDbfFiles({ resolve: () => null }, dir);
    expect(() => dbfFolderTables(folderToken)).toThrow('Invalid DBF folder');
  });
});
