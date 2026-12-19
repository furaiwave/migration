import { BadRequestException } from '@nestjs/common';
import { existsSync } from 'fs';
import { basename } from 'path';

/** Maps a token from the desktop app's file dialog to the chosen file. */
export interface SqliteFiles {
  resolve(token: string): { path: string; create: boolean } | null;
}

let files: SqliteFiles | null = null;

/** Installed only by the desktop host; the web deployment never opens SQLite files. */
export function setSqliteFiles(resolver: SqliteFiles | null): void {
  files = resolver;
}

export function sqliteFile(token: unknown): { path: string; create: boolean } {
  if (!files)
    throw new BadRequestException(
      'SQLite files are available in the desktop app',
    );
  const file =
    typeof token === 'string' && /^sqlite-[0-9a-f]{32}$/.test(token)
      ? files.resolve(token)
      : null;
  if (!file) throw new BadRequestException('Invalid SQLite file');
  if (!file.create && !existsSync(file.path))
    throw new BadRequestException(
      'The SQLite file is missing: ' + basename(file.path),
    );
  return file;
}
