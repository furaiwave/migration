import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSqliteFiles, sqliteFile } from './sqlite-files';

describe('sqliteFile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-files-'));
  const existing = join(dir, 'shop.sqlite');
  writeFileSync(existing, '');
  const grants: Record<string, { path: string; create: boolean }> = {
    ['sqlite-' + 'a'.repeat(32)]: { path: existing, create: false },
    ['sqlite-' + 'b'.repeat(32)]: {
      path: join(dir, 'gone.sqlite'),
      create: false,
    },
    ['sqlite-' + 'c'.repeat(32)]: {
      path: join(dir, 'new.sqlite'),
      create: true,
    },
  };
  afterEach(() => setSqliteFiles(null));

  it('refuses SQLite outside the desktop app', () => {
    expect(() => sqliteFile('sqlite-' + 'a'.repeat(32))).toThrow(
      'SQLite files are available in the desktop app',
    );
  });

  it('resolves a granted token to its file', () => {
    setSqliteFiles({ resolve: (token) => grants[token] ?? null });
    expect(sqliteFile('sqlite-' + 'a'.repeat(32))).toEqual({
      path: existing,
      create: false,
    });
  });

  it('treats unknown and malformed tokens alike', () => {
    setSqliteFiles({ resolve: (token) => grants[token] ?? null });
    for (const token of [
      'sqlite-' + 'd'.repeat(32),
      '../etc/passwd',
      42,
      undefined,
    ])
      expect(() => sqliteFile(token)).toThrow('Invalid SQLite file');
  });

  it('names a missing file without revealing its folder', () => {
    setSqliteFiles({ resolve: (token) => grants[token] ?? null });
    expect(() => sqliteFile('sqlite-' + 'b'.repeat(32))).toThrow(
      'The SQLite file is missing: gone.sqlite',
    );
  });

  it('accepts a file that is still to be created', () => {
    setSqliteFiles({ resolve: (token) => grants[token] ?? null });
    expect(sqliteFile('sqlite-' + 'c'.repeat(32))).toEqual({
      path: join(dir, 'new.sqlite'),
      create: true,
    });
  });
});
