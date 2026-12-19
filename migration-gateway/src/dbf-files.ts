import { BadRequestException } from '@nestjs/common';
import { existsSync } from 'fs';
import { basename } from 'path';

/** Maps a token from the desktop app's file dialog to the chosen table. */
export interface DbfFiles {
  resolve(token: string): { path: string } | null;
}

let files: DbfFiles | null = null;
let backups = '';

/** Installed only by the desktop host: uploaded copies in the web deployment are never edited. */
export function setDbfFiles(resolver: DbfFiles | null, backupRoot = ''): void {
  files = resolver;
  backups = backupRoot;
}

/** Where tables are copied before their first change in this run. */
export function dbfBackupRoot(): string {
  return backups;
}

export function dbfFile(token: unknown): { path: string } {
  if (!files)
    throw new BadRequestException(
      'DBF editing is available in the desktop app',
    );
  const file =
    typeof token === 'string' && /^dbf-[0-9a-f]{32}$/.test(token)
      ? files.resolve(token)
      : null;
  if (!file) throw new BadRequestException('Invalid DBF file');
  if (!existsSync(file.path))
    throw new BadRequestException(
      'The DBF file is missing: ' + basename(file.path),
    );
  return { path: file.path };
}
