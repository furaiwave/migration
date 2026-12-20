import { BadRequestException } from '@nestjs/common';
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from 'fs';
import { basename, dirname, extname, join } from 'path';

/**
 * Maps tokens from the desktop app to what the user chose: a table from the file dialog, or a
 * folder of tables kept like a connection. resolveFolder is absent in desktop builds before folders.
 */
export interface DbfFiles {
  resolve(token: string): { path: string } | null;
  resolveFolder?(token: string): { path: string } | null;
}

/** A table inside a granted folder, as the editor lists it. */
export interface DbfFolderTable {
  readonly name: string;
  readonly size: number;
  /** ISO time of the last change on disk. */
  readonly modified: string;
  /** From the table header; null when the file is not a readable DBF table. */
  readonly records: number | null;
  /** Whether a memo file (FPT or DBT) with the same name sits beside it. */
  readonly memo: boolean;
}

export interface DbfFolderListing {
  readonly name: string;
  readonly tables: DbfFolderTable[];
}

const FILE_TOKEN = /^dbf-[0-9a-f]{32}$/;
const FOLDER_TOKEN = /^dbfdir-[0-9a-f]{32}$/;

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

function desktopFiles(): DbfFiles {
  if (!files)
    throw new BadRequestException(
      'DBF editing is available in the desktop app',
    );
  return files;
}

export function dbfFile(token: unknown): { path: string } {
  const resolver = desktopFiles();
  const file =
    typeof token === 'string' && FILE_TOKEN.test(token)
      ? resolver.resolve(token)
      : null;
  if (!file) throw new BadRequestException('Invalid DBF file');
  if (!existsSync(file.path))
    throw new BadRequestException(
      'The DBF file is missing: ' + basename(file.path),
    );
  return { path: file.path };
}

/** The display name of a folder; a drive root (D:\) has no base name. */
const folderName = (path: string) => basename(path) || path;

/** The path of a granted folder that still exists. */
function dbfFolder(token: unknown): string {
  const resolver = desktopFiles();
  const folder =
    typeof token === 'string' && FOLDER_TOKEN.test(token)
      ? (resolver.resolveFolder?.(token) ?? null)
      : null;
  if (!folder) throw new BadRequestException('Invalid DBF folder');
  let isFolder = false;
  try {
    isFolder = statSync(folder.path).isDirectory();
  } catch {
    /* missing or unreadable: answered below */
  }
  if (!isFolder)
    throw new BadRequestException(
      'The DBF folder is missing: ' + folderName(folder.path),
    );
  return folder.path;
}

const isTableName = (name: string) => extname(name).toLowerCase() === '.dbf';

/** Same file system entry name, ignoring case where the system does. */
const samePath = (a: string, b: string) =>
  process.platform === 'win32' || process.platform === 'darwin'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;

/**
 * The table a request names: either { file } from the file dialog, or { folder, table } for a table
 * directly inside a granted folder. A table name is a plain .dbf file name, never a path, and a link
 * inside the folder that points elsewhere is refused.
 */
export function dbfTable(body: {
  file?: unknown;
  folder?: unknown;
  table?: unknown;
}): { path: string } {
  if (body.folder === undefined) return dbfFile(body.file);
  if (body.file !== undefined)
    throw new BadRequestException('Invalid DBF file');
  const folder = dbfFolder(body.folder);
  const table = body.table;
  if (
    typeof table !== 'string' ||
    table.length > 255 ||
    table.startsWith('.') ||
    /[\\/:\0]/.test(table) ||
    !isTableName(table)
  )
    throw new BadRequestException('Invalid DBF table');
  const path = join(folder, table);
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    throw new BadRequestException('The DBF file is missing: ' + table);
  }
  // The resolved entry must itself be a .dbf table: a link named x.dbf, or a Windows short name
  // (LONGNA~1.DBF for longname.dbfx), can stand for another kind of file in the same folder.
  if (
    !samePath(dirname(real), realpathSync.native(folder)) ||
    !isTableName(real) ||
    !statSync(real).isFile()
  )
    throw new BadRequestException('Invalid DBF table');
  return { path };
}

/** The record count from a table header, or null when the file is not a DBF table. */
function recordCount(path: string, size: number): number | null {
  if (size < 33) return null;
  const head = Buffer.alloc(32);
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    if (readSync(fd, head, 0, 32, 0) < 32) return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
  const headerLength = head.readUInt16LE(8);
  if (headerLength < 33 || headerLength > size) return null;
  return head.readUInt32LE(4);
}

/** The .dbf tables directly inside a granted folder, by name. */
export function dbfFolderTables(token: unknown): DbfFolderListing {
  const folder = dbfFolder(token);
  const entries = readdirSync(folder, { withFileTypes: true });
  const memos = new Set(
    entries
      .filter(
        (e) =>
          e.isFile() &&
          ['.fpt', '.dbt'].includes(extname(e.name).toLowerCase()),
      )
      .map((e) => basename(e.name, extname(e.name)).toLowerCase()),
  );
  const tables: DbfFolderTable[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isTableName(entry.name)) continue;
    const path = join(folder, entry.name);
    let stat: Stats;
    try {
      stat = statSync(path);
    } catch {
      continue; // removed while listing
    }
    tables.push({
      name: entry.name,
      size: stat.size,
      modified: stat.mtime.toISOString(),
      records: recordCount(path, stat.size),
      memo: memos.has(basename(entry.name, extname(entry.name)).toLowerCase()),
    });
  }
  tables.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
  return { name: folderName(folder), tables };
}
