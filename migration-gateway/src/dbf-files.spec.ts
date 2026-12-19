import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { dbfBackupRoot, dbfFile, setDbfFiles } from './dbf-files';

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
