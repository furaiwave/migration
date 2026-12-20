import { NativeConnectorService } from './native-connector.service';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs';
import { basename, dirname, join } from 'path';
import { iterateRecords } from '../addon';
import { createDecoder } from '../codepages';
import { dbfBackupRoot } from '../dbf-files';
import { diskBytes } from '../file-bytes';
import { memoFormatOf, openMemo, type MemoReader } from '../memo';
import type { DbfFieldDescriptor } from '../types/dbf-field.types';
import { fold } from './dbf-browse';
import { eventLoopTurns } from '../event-loop';
import {
  editorValue,
  EditError,
  encodeValue,
  openTable,
  type OpenedTable,
} from './dbf-edit';

/**
 * The writing half of DBF editing. Every change is one record: it is read again right before the
 * write and compared with the version the user saw, the table is backed up before its first change
 * in this run, and nothing outside the record (and the header's date and count) is touched.
 */

export const CONFLICT = 'The record was changed by another program. Reload it.';
export const APPENDING =
  'Another program is adding records to this table. Try again in a moment.';
export const LOCKED =
  'The record is locked by another program. Try again when it is released there.';
export const TABLE_LOCKED =
  'Another program has locked the table or is adding a record. Try again in a moment.';
const EXCLUSIVE = 'The table is open exclusively in another program';

type RecordWriter = Pick<NativeConnectorService, 'dbfWrite'>;
let standalone: RecordWriter | undefined;

/**
 * Writes go through the Rust connector: it takes the record locks of Clipper, Harbour, FoxPro and
 * Visual FoxPro (Node cannot lock byte ranges), checks under them that the record still holds
 * `expected`, writes it with the header date, and releases them.
 */
async function writeLocked(
  connector: RecordWriter | undefined,
  path: string,
  opened: OpenedTable,
  change: { recno?: number; expected?: Buffer; data: Buffer },
): Promise<number> {
  const { header } = opened.parsed;
  const now = new Date();
  try {
    const { recno } = await (
      connector ?? (standalone ??= new NativeConnectorService())
    ).dbfWrite({
      path,
      headerLength: header.firstRecordOffset,
      recordLength: header.recordLength,
      recno: change.recno,
      expected: change.expected?.toString('base64'),
      data: change.data.toString('base64'),
      date: [now.getFullYear() - 1900, now.getMonth() + 1, now.getDate()],
    });
    return recno;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (
      [CONFLICT, APPENDING, LOCKED, TABLE_LOCKED, EXCLUSIVE].includes(message)
    )
      throw new ConflictException(message);
    throw error;
  }
}
const DELETED = 0x2a;
const LIVE = 0x20;

export interface EditRow {
  readonly recno: number;
  readonly deleted: boolean;
  /** SHA-1 of the record's bytes when it was read; a write must name it. */
  readonly version: string;
  readonly values: Readonly<Record<string, string | null>>;
}

export interface RowsQuery {
  readonly offset: number;
  readonly limit: number;
  readonly search: string;
  readonly column: string | null;
  readonly deleted: 'live' | 'deleted' | 'all';
  readonly encoding?: string | null;
}

export const versionOf = (record: Buffer): string =>
  createHash('sha1').update(record).digest('hex');

function memoOf(opened: OpenedTable): MemoReader | null {
  const format = opened.memo ? memoFormatOf(opened.memo) : null;
  if (!opened.memo || !format) return null;
  try {
    return openMemo(diskBytes(opened.memo), format);
  } catch {
    return null;
  }
}

function rowOf(
  opened: OpenedTable,
  record: Buffer,
  recno: number,
  memo: MemoReader | null,
): EditRow {
  const { header } = opened.parsed;
  const decoder = createDecoder(opened.parsed.encoding);
  const values: Record<string, string | null> = {};
  for (const field of header.fields)
    if (!field.system)
      values[field.name] = editorValue(
        field,
        record,
        header.typeByte,
        decoder,
        memo,
      );
  return {
    recno,
    deleted: record[0] === DELETED,
    version: versionOf(record),
    values,
  };
}

export async function readRows(
  path: string,
  query: RowsQuery,
): Promise<{ total: number; rows: EditRow[] }> {
  // The scan is synchronous and runs in the desktop app's main process: hand the loop a turn now and then.
  const turn = eventLoopTurns();
  const opened = openTable(path, query.encoding ?? null);
  const memo = memoOf(opened);
  const needle = fold(query.search.trim());
  const rows: EditRow[] = [];
  let total = 0;
  for (const { record, recno } of iterateRecords(
    diskBytes(path),
    opened.parsed.header,
  )) {
    await turn();
    const deleted = record[0] === DELETED;
    if (
      (query.deleted === 'live' && deleted) ||
      (query.deleted === 'deleted' && !deleted)
    )
      continue;
    const row = rowOf(opened, Buffer.from(record), recno, memo);
    if (needle) {
      const cells = query.column
        ? [row.values[query.column]]
        : Object.values(row.values);
      if (
        !cells.some(
          (v) => v !== null && v !== undefined && fold(v).includes(needle),
        )
      )
        continue;
    }
    if (total >= query.offset && rows.length < query.limit) rows.push(row);
    total++;
  }
  return { total, rows };
}

// ------------------------------------------------------------------ files

function readAt(fd: number, position: number, length: number): Buffer {
  const out = Buffer.alloc(length);
  const read = fs.readSync(fd, out, 0, length, position);
  if (read !== length)
    throw new NotFoundException('The record is beyond the end of the file');
  return out;
}

const backedUp = new Set<string>();
/** Backups being made now: a second change in the meantime waits for the same copy. */
const backingUp = new Map<string, Promise<void>>();
/** Folds case only where the file system does: CLIENTS.DBF and clients.dbf are two tables on Linux. */
const keyOf = (path: string) => {
  const real = fs.realpathSync.native(path);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? real.toLowerCase()
    : real;
};

/** Opening a table in the editor starts a new editing session: its first change is backed up again. */
export function startEditing(path: string): void {
  backedUp.delete(keyOf(path));
}

/**
 * Creates a folder no earlier backup used, in local time: 20261219-153012-CLIENTS.DBF(-2…). The
 * folder is created here, so two backups started in the same second never share one.
 */
async function backupFolder(root: string, name: string): Promise<string> {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  await fs.promises.mkdir(root, { recursive: true });
  for (let n = 1; ; n++) {
    const folder = join(root, `${stamp}-${name}${n > 1 ? `-${n}` : ''}`);
    try {
      await fs.promises.mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * Copies the table, its memo and every index the editor counted once per editing session, before
 * the first change; refuses the change when the copy cannot be made.
 */
async function ensureBackup(path: string, opened: OpenedTable): Promise<void> {
  const key = keyOf(path);
  if (backedUp.has(key)) return;
  let pending = backingUp.get(key);
  if (!pending) {
    pending = makeBackup(path, opened, key).finally(() =>
      backingUp.delete(key),
    );
    backingUp.set(key, pending);
  }
  await pending;
}

async function makeBackup(
  path: string,
  opened: OpenedTable,
  key: string,
): Promise<void> {
  const root = dbfBackupRoot();
  try {
    if (!root) throw new Error('no backup folder');
    const folder = await backupFolder(root, basename(path));
    const { memoFile, indexFiles } = opened.table;
    for (const name of [
      basename(path),
      ...(memoFile ? [memoFile] : []),
      ...indexFiles,
    ])
      await fs.promises.copyFile(
        join(dirname(path), name),
        join(folder, name),
        fs.constants.COPYFILE_EXCL,
      );
  } catch {
    throw new ConflictException(
      'The backup copy could not be made, so nothing was changed',
    );
  }
  backedUp.add(key);
}

// ------------------------------------------------------------------ writes

interface Located {
  readonly opened: OpenedTable;
  readonly position: number;
  readonly length: number;
}

function locate(
  path: string,
  recno: number,
  encoding: string | null | undefined,
): Located {
  const opened = openTable(path, encoding ?? null);
  const { recordCount, firstRecordOffset, recordLength } = opened.parsed.header;
  if (!Number.isInteger(recno) || recno < 1 || recno > recordCount)
    throw new NotFoundException(`Record ${recno} does not exist`);
  return {
    opened,
    position: firstRecordOffset + (recno - 1) * recordLength,
    length: recordLength,
  };
}

function fieldsByName(opened: OpenedTable): Map<string, DbfFieldDescriptor> {
  return new Map(
    opened.parsed.header.fields
      .filter((f) => !f.system)
      .map((f) => [f.name, f]),
  );
}

/** Puts the encoded values into `record`; returns whether any byte changed. */
function apply(
  opened: OpenedTable,
  record: Buffer,
  values: Readonly<Record<string, string>>,
  memo: MemoReader | null,
): boolean {
  const fields = fieldsByName(opened);
  const editable = new Map(opened.table.fields.map((f) => [f.name, f]));
  const { typeByte } = opened.parsed.header;
  const decoder = createDecoder(opened.parsed.encoding);
  let dirty = false;
  for (const [name, value] of Object.entries(values)) {
    const field = fields.get(name);
    const info = editable.get(name);
    if (!field || !info) throw new EditError(`Unknown field: ${name}`);
    const shown = editorValue(field, record, typeByte, decoder, memo);
    if (shown === value) continue;
    if (!info.editable)
      throw new EditError(`${name} cannot be edited: ${info.reason}`);
    encodeValue(
      field,
      value,
      typeByte,
      opened.encoder ?? {
        name: opened.parsed.encoding,
        encode: () => {
          throw new EditError(`${name} cannot be edited`);
        },
      },
    ).copy(record, field.offset);
    const bit = field.nullFlags?.nullBit;
    if (bit !== undefined && field.nullFlags)
      record[field.nullFlags.offset + (bit >> 3)] &= ~(1 << (bit & 7));
    dirty = true;
  }
  return dirty;
}

export async function updateRecord(
  path: string,
  change: {
    recno: number;
    version: string;
    values: Readonly<Record<string, string>>;
    encoding?: string | null;
  },
  connector?: RecordWriter,
): Promise<EditRow> {
  const { opened, position, length } = locate(
    path,
    change.recno,
    change.encoding,
  );
  const memo = memoOf(opened);
  const current = readRecord(path, position, length);
  if (versionOf(current) !== change.version)
    throw new ConflictException(CONFLICT);
  const next = Buffer.from(current);
  if (!apply(opened, next, change.values, memo))
    return rowOf(opened, current, change.recno, memo);
  await ensureBackup(path, opened);
  await writeLocked(connector, path, opened, {
    recno: change.recno,
    expected: current,
    data: next,
  });
  return rowOf(opened, next, change.recno, memo);
}

function readRecord(path: string, position: number, length: number): Buffer {
  const fd = fs.openSync(path, 'r');
  try {
    return readAt(fd, position, length);
  } finally {
    fs.closeSync(fd);
  }
}

export async function setDeleted(
  path: string,
  change: {
    recno: number;
    version: string;
    deleted: boolean;
    encoding?: string | null;
  },
  connector?: RecordWriter,
): Promise<EditRow> {
  const { opened, position, length } = locate(
    path,
    change.recno,
    change.encoding,
  );
  if (!opened.table.canDelete)
    throw new EditError(
      opened.table.deleteReason ?? 'Records cannot be deleted',
    );
  const memo = memoOf(opened);
  const current = readRecord(path, position, length);
  if (versionOf(current) !== change.version)
    throw new ConflictException(CONFLICT);
  const next = Buffer.from(current);
  next[0] = change.deleted ? DELETED : LIVE;
  if (next[0] === current[0]) return rowOf(opened, current, change.recno, memo);
  await ensureBackup(path, opened);
  await writeLocked(connector, path, opened, {
    recno: change.recno,
    expected: current,
    data: next,
  });
  return rowOf(opened, next, change.recno, memo);
}

export async function appendRecord(
  path: string,
  change: {
    values: Readonly<Record<string, string>>;
    encoding?: string | null;
  },
  connector?: RecordWriter,
): Promise<EditRow> {
  const opened = openTable(path, change.encoding ?? null);
  if (!opened.table.canAppend)
    throw new EditError(opened.table.appendReason ?? 'Records cannot be added');
  const { header } = opened.parsed;
  const record = Buffer.alloc(header.recordLength, 0x20);
  for (const field of header.fields) {
    // Binary fields start as zeros (empty), text fields and 10-byte memo pointers as blanks.
    if (
      field.system ||
      ['I', 'Y', 'T', 'B', 'Q', '@', 'O', '0'].includes(field.type) ||
      (['M', 'G', 'P', 'W'].includes(field.type) && field.length === 4)
    )
      record.fill(0, field.offset, field.offset + field.length);
  }
  apply(opened, record, change.values, null);
  await ensureBackup(path, opened);
  // The connector counts the record and refuses while another program is part-way through
  // its own append (more bytes than the count says).
  const recno = await writeLocked(connector, path, opened, { data: record });
  return rowOf(opened, record, recno, memoOf(opened));
}
