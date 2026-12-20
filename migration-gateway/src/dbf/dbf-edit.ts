import { BadRequestException, ConflictException } from '@nestjs/common';
import * as fs from 'fs';
import { basename, dirname, extname, join, sep } from 'path';
import { fieldBytes, isDbase7, previewValue } from '../addon';
import { readCdxTags } from '../cdx';
import { createDecoder, type TextDecoderLike } from '../codepages';
import { diskBytes, readBytes } from '../file-bytes';
import { memoFormatOf, VFP_TYPE_BYTES, type MemoReader } from '../memo';
import type { DbfFieldDescriptor } from '../types/dbf-field.types';
import { parseTable } from './dbf-parse';

/**
 * Editing DBF tables in place, for the desktop app. Only single records are ever written, in the
 * table's own byte layout and code page, so the legacy program that owns the table keeps working.
 * This half describes what may be edited and turns the values the reader shows back into bytes.
 */

/** A value the user typed that the field cannot hold: answered as 400 with this message. */
export class EditError extends BadRequestException {}

export interface TextEncoderLike {
  readonly name: string;
  /** Throws Unencodable for a character the code page lacks. */
  encode(text: string): Buffer;
}

class Unencodable extends Error {
  constructor(readonly character: string) {
    super(character);
  }
}

/** UTF-8 or a single-byte code page (reverse of the reader's decoder); null for multi-byte ones. */
export function encoderFor(encoding: string): TextEncoderLike | null {
  if (/^utf-?8$/i.test(encoding))
    return { name: encoding, encode: (text) => Buffer.from(text, 'utf8') };
  let decoder: TextDecoderLike;
  try {
    decoder = createDecoder(encoding);
  } catch {
    return null;
  }
  const all = Uint8Array.from({ length: 256 }, (_, b) => b);
  const singles = [...all].map((b) => decoder.decode(Uint8Array.of(b)));
  if (
    singles.some((c) => [...c].length !== 1) ||
    decoder.decode(all) !== singles.join('')
  )
    return null;
  const bytes = new Map<string, number>();
  singles.forEach((c, b) => {
    if (c !== '\ufffd' && !bytes.has(c)) bytes.set(c, b);
  });
  return {
    name: encoding,
    encode(text) {
      const out: number[] = [];
      for (const c of text) {
        const b = bytes.get(c);
        if (b === undefined) throw new Unencodable(c);
        out.push(b);
      }
      return Buffer.from(out);
    },
  };
}

const MS_PER_DAY = 86_400_000;
const JULIAN_UNIX_EPOCH = 2440588;
const NUMBER = /^-?\d+(?:\.(\d+))?$/;

function validDate(year: number, month: number, day: number): number | null {
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.getTime()
    : null;
}

/** "1.500" with 2 decimals → "1.50"; null when a non-zero digit would be lost. */
function fixed(value: string, decimals: number): string | null {
  const match = NUMBER.exec(value);
  if (!match) return null;
  const [whole, fraction = ''] = value.split('.');
  if (/[1-9]/.test(fraction.slice(decimals))) return null;
  const kept = fraction.slice(0, decimals).padEnd(decimals, '0');
  return decimals > 0 ? `${whole}.${kept}` : whole;
}

/**
 * The bytes of one field for `value`, written the way the reader shows it (see previewValue):
 * C/N/F/I/Y/B plain text, D YYYYMMDD, L true/false/'', T "YYYY-MM-DD HH:MM:SS[.mmm]".
 */
export function encodeValue(
  field: DbfFieldDescriptor,
  value: string,
  typeByte: number,
  encoder: TextEncoderLike,
): Buffer {
  const { name, length } = field;
  const blank = () => Buffer.alloc(length, 0x20);
  const text = (bytes: Buffer, alignRight = false) => {
    if (bytes.length > length)
      throw new EditError(
        `Too long for ${name}: ${bytes.length} of ${length} bytes`,
      );
    const out = blank();
    bytes.copy(out, alignRight ? length - bytes.length : 0);
    return out;
  };
  switch (field.type) {
    case 'C':
      try {
        return text(encoder.encode(value));
      } catch (error) {
        if (error instanceof Unencodable)
          throw new EditError(
            `${name}: "${error.character}" cannot be stored in ${encoder.name}`,
          );
        throw error;
      }
    case 'N':
    case 'F': {
      if (value.trim() === '') return blank();
      if (!NUMBER.test(value.trim()))
        throw new EditError(`${name} is not a number`);
      const formatted = fixed(value.trim(), field.decimalCount);
      if (formatted === null)
        throw new EditError(
          `Too many decimals for ${name} (${field.decimalCount} allowed)`,
        );
      if (formatted.length > length)
        throw new EditError(`${name} does not fit ${length} characters`);
      return text(Buffer.from(formatted, 'latin1'), true);
    }
    case 'D': {
      if (value === '') return blank();
      const m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
      if (!m || validDate(+m[1], +m[2], +m[3]) === null)
        throw new EditError(`${name} is not a valid date (YYYYMMDD)`);
      return Buffer.from(value, 'latin1');
    }
    case 'L': {
      const v = value.trim().toLowerCase();
      if (v === '') return blank();
      if (['true', 't', 'y', 'yes'].includes(v)) return Buffer.from('T');
      if (['false', 'f', 'n', 'no'].includes(v)) return Buffer.from('F');
      throw new EditError(`${name} must be true, false or empty`);
    }
    case 'I': {
      const out = Buffer.alloc(4);
      if (value.trim() === '') return out;
      if (!/^-?\d+$/.test(value.trim()))
        throw new EditError(`${name} is not a whole number`);
      const n = Number(value);
      if (n < -2147483648 || n > 2147483647)
        throw new EditError(`${name} is out of range`);
      out.writeInt32LE(n);
      return out;
    }
    case 'Y': {
      const out = Buffer.alloc(8);
      if (value.trim() === '') return out;
      if (!NUMBER.test(value.trim()))
        throw new EditError(`${name} is not a number`);
      const formatted = fixed(value.trim(), 4);
      if (formatted === null)
        throw new EditError(`Too many decimals for ${name} (4 allowed)`);
      const scaled = BigInt(formatted.replace('.', ''));
      if (scaled < -(2n ** 63n) || scaled >= 2n ** 63n)
        throw new EditError(`${name} is out of range`);
      out.writeBigInt64LE(scaled);
      return out;
    }
    case 'B': {
      const out = Buffer.alloc(8);
      if (value.trim() === '') return out;
      const n = Number(value);
      if (
        !/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value.trim()) ||
        !Number.isFinite(n)
      )
        throw new EditError(`${name} is not a number`);
      out.writeDoubleLE(n);
      return out;
    }
    case 'T': {
      const out = Buffer.alloc(8);
      if (value.trim() === '') return out;
      const m =
        /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?)?$/.exec(
          value.trim(),
        );
      const day = m ? validDate(+m[1], +m[2], +m[3]) : null;
      const [h, min, sec] = [m?.[4], m?.[5], m?.[6]].map((v) => +(v ?? 0));
      if (!m || day === null || h > 23 || min > 59 || sec > 59)
        throw new EditError(
          `${name} is not a valid date and time (YYYY-MM-DD HH:MM:SS)`,
        );
      const ms =
        ((h * 60 + min) * 60 + sec) * 1000 + +(m[7] ?? '0').padEnd(3, '0');
      out.writeInt32LE(Math.round(day / MS_PER_DAY) + JULIAN_UNIX_EPOCH, 0);
      out.writeInt32LE(ms, 4);
      return out;
    }
    default:
      throw new EditError(`${name} cannot be edited`);
  }
}

export interface EditableField {
  readonly name: string;
  readonly type: string;
  readonly length: number;
  readonly decimals: number;
  readonly editable: boolean;
  readonly reason: string | null;
}

export interface EditableTable {
  readonly name: string;
  readonly encoding: string;
  readonly recordCount: number;
  readonly fields: readonly EditableField[];
  readonly indexFiles: readonly string[];
  readonly memoFile: string | null;
  readonly canAppend: boolean;
  readonly appendReason: string | null;
  readonly canDelete: boolean;
  readonly deleteReason: string | null;
  /** Something the user should know before editing this table, or null. */
  readonly notice: string | null;
}

const WRITABLE = new Set(['C', 'N', 'F', 'D', 'L', 'I', 'Y', 'T', 'B']);
const DBASE7_WRITABLE = new Set(['C', 'N', 'F', 'D', 'L']);
/** Visual FoxPro binary numbers, and the only widths they are written with. */
const BINARY_WIDTH: Readonly<Record<string, number>> = {
  I: 4,
  Y: 8,
  T: 8,
  B: 8,
};
export const REASONS = {
  type: 'Memo and binary fields are read-only',
  encoding: 'The code page of this table cannot be written',
  unreadableIndex: 'This index file cannot be read; fields are read-only',
  format: 'This table format cannot be written',
  append:
    'Records cannot be added to a table with an index: the index would miss them',
  autoIncrement:
    'Records cannot be added to a table with an auto-increment field',
  deletedIndex:
    'Records cannot be deleted or restored here: an index depends on the deleted mark',
  unreadableDelete:
    'Records cannot be deleted or restored here: an index file cannot be read',
  database:
    'This table belongs to a database container: delete records in the program that owns it',
  databaseNotice:
    'This table belongs to a database container: its field rules and triggers are not run here',
} as const;

const INDEX_EXTENSIONS = ['.cdx', '.mdx', '.idx', '.ndx', '.ntx', '.nsx'];
/**
 * Where the key expression, and the FOR condition when the format has one, start in single-key
 * index headers: Clipper/Harbour .NTX keep it at 282, FoxPro .IDX at 236, dBASE .NDX has none.
 */
const KEY_AT: Readonly<Record<string, { key: number; filter: number | null }>> =
  {
    '.ntx': { key: 22, filter: 282 },
    '.idx': { key: 16, filter: 236 },
    '.ndx': { key: 24, filter: null },
  };
const EXPRESSION = /^[\p{L}\p{N}_ ()+\-*/,.'"!<>=#$&|[\]]+$/u;

/**
 * The memo file with the table's base name, and every index file in the folder that may belong to
 * this table. Clipper and FoxPro programs name their indexes freely (CLINAME.NTX for CLIENTS.DBF),
 * and an index file does not say which table it keys, so any index in the folder counts: only one
 * named after another table of the folder (ORDERS.CDX beside ORDERS.DBF) is left out.
 */
export function siblingsOf(path: string): {
  memo: string | null;
  index: string[];
} {
  const ext = (n: string) => extname(n).toLowerCase();
  const stem = (n: string) => basename(n, extname(n)).toLowerCase();
  const base = stem(path);
  const all = fs.readdirSync(dirname(path));
  const tables = new Set(
    all.filter((n) => ext(n) === '.dbf' && stem(n) !== base).map(stem),
  );
  const own = all.filter((n) => stem(n) === base);
  return {
    memo:
      own.find((n) => ext(n) === '.fpt') ??
      own.find((n) => ext(n) === '.dbt') ??
      null,
    index: all.filter(
      (n) => INDEX_EXTENSIONS.includes(ext(n)) && !tables.has(stem(n)),
    ),
  };
}

/** Upper-cased names in an index expression, national letters included (Cyrillic field names too). */
const identifiers = (expression: string) =>
  new Set(expression.toUpperCase().match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []);

interface IndexKey {
  readonly name: string;
  readonly expression: string;
  readonly filter: string | null;
}

/** The keys of one index file, or null when its format is unknown or it cannot be read. */
function indexKeys(file: string, decoder: TextDecoderLike): IndexKey[] | null {
  const ext = extname(file).toLowerCase();
  try {
    if (ext === '.cdx')
      return readCdxTags(diskBytes(file), decoder).map((t) => ({
        name: t.name,
        expression: t.expression,
        filter: t.filter ?? null,
      }));
    const at = KEY_AT[ext];
    if (at === undefined) return null;
    const source = diskBytes(file);
    // '' when the header holds no expression there, null when it cannot be read as one.
    const expressionAt = (offset: number): string | null => {
      const head = readBytes(source, offset, 256);
      const end = head.indexOf(0);
      if (end < 0) return null;
      const text = decoder.decode(head.subarray(0, end)).trim();
      return text === '' || EXPRESSION.test(text) ? text : null;
    };
    const expression = expressionAt(at.key);
    if (!expression) return null;
    // A field named only in the FOR condition still decides which records the index holds.
    const filter = at.filter === null ? '' : expressionAt(at.filter);
    if (filter === null) return null;
    return [{ name: basename(file), expression, filter: filter || null }];
  } catch {
    return null;
  }
}

/** Answers a file the system would not open: a locked table is named as such, never its folder. */
export function failure(error: unknown, path?: string): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    throw new BadRequestException('The table is read-only');
  if (code === 'EBUSY')
    throw new ConflictException(
      'The table is open exclusively in another program',
    );
  if (code && path)
    throw new EditError(
      `${basename(path)}: the file cannot be opened (${code})`,
    );
  throw error;
}

/**
 * The value the editor shows and compares against. Character fields keep their leading blanks:
 * legacy programs store right-justified keys (STR(n, 5)) and look them up with those blanks.
 */
export function editorValue(
  field: DbfFieldDescriptor,
  record: Buffer,
  typeByte: number,
  decoder: TextDecoderLike,
  memo: MemoReader | null,
): string | null {
  if (field.type !== 'C' || field.system)
    return previewValue(field, record, typeByte, decoder, memo);
  const slice = fieldBytes(record, field);
  if (slice === null) return null;
  return decoder.decode(slice).replace(/[\0 ]+$/, '');
}

export interface OpenedTable {
  readonly table: EditableTable;
  readonly parsed: ReturnType<typeof parseTable>;
  readonly encoder: TextEncoderLike | null;
  readonly memo: string | null;
}

/** VFP keeps the next auto-increment value in the field descriptor: appending would have to bump it. */
function hasAutoIncrement(
  path: string,
  typeByte: number,
  fields: readonly DbfFieldDescriptor[],
): boolean {
  if (fields.some((f) => f.type === '+')) return true;
  if (!VFP_TYPE_BYTES.has(typeByte)) return false;
  const header = readBytes(diskBytes(path), 0, 32 + fields.length * 32);
  return fields.some((_, i) => (header[32 + i * 32 + 18] & 0x08) !== 0);
}

/** Reads the header and field list only; errors never carry the table's folder. */
function parse(path: string, memo: string | null, encoding: string | null) {
  try {
    fs.closeSync(fs.openSync(path, 'r'));
  } catch (error) {
    failure(error, path);
  }
  const memoFormat = memo ? memoFormatOf(memo) : null;
  try {
    return parseTable(
      basename(path),
      diskBytes(path),
      memo && memoFormat
        ? {
            fileName: basename(memo),
            format: memoFormat,
            buffer: diskBytes(memo),
          }
        : null,
      null,
      0,
      encoding,
      false,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) failure(error, path);
    const message = error instanceof Error ? error.message : String(error);
    throw new EditError(message.split(dirname(path) + sep).join(''));
  }
}

export function openTable(
  path: string,
  encoding: string | null = null,
): OpenedTable {
  const { memo, index } = siblingsOf(path);
  const memoPath = memo ? join(dirname(path), memo) : null;
  const parsed = parse(path, memoPath, encoding);
  const { typeByte, fields: descriptors } = parsed.header;
  const vfp = VFP_TYPE_BYTES.has(typeByte);
  const encoder = encoderFor(parsed.encoding);
  const decoder = createDecoder(parsed.encoding);
  const keys = index.map((n) => indexKeys(join(dirname(path), n), decoder));
  const unreadable = keys.some((k) => k === null);
  const tags = keys.flatMap((k) => k ?? []);
  const uses = (tag: IndexKey, name: string) =>
    identifiers(tag.expression).has(name) ||
    identifiers(tag.filter ?? '').has(name);

  // One gate for "can this file be written at all": dBASE II, field lengths that do not add up to
  // the record (Clipper's long character fields), and dBASE IV's encrypted or unfinished tables.
  const head = readBytes(diskBytes(path), 0, 32);
  const formatOk =
    typeByte !== 0x02 &&
    1 + descriptors.reduce((sum, f) => sum + f.length, 0) ===
      parsed.header.recordLength &&
    head[14] === 0 &&
    head[15] === 0;
  const database = vfp && parsed.header.tableFlags.isDatabase;

  const fields = descriptors
    .filter((f) => !f.system)
    .map((f): EditableField => {
      const usedBy = tags.find((t) => uses(t, f.name.toUpperCase()));
      const width = BINARY_WIDTH[f.type];
      const writable =
        (isDbase7(typeByte) ? DBASE7_WRITABLE : WRITABLE).has(f.type) &&
        (width === undefined || (vfp && f.length === width));
      const reason = !formatOk
        ? REASONS.format
        : unreadable
          ? REASONS.unreadableIndex
          : !writable
            ? REASONS.type
            : usedBy
              ? `Used by index ${usedBy.name}`
              : f.type === 'C' && !encoder
                ? REASONS.encoding
                : null;
      return {
        name: f.name,
        type: f.type,
        length: f.length,
        decimals: f.decimalCount,
        editable: reason === null,
        reason,
      };
    });
  const appendReason = !formatOk
    ? REASONS.format
    : index.length > 0
      ? REASONS.append
      : hasAutoIncrement(path, typeByte, descriptors)
        ? REASONS.autoIncrement
        : null;
  const deleteReason = !formatOk
    ? REASONS.format
    : unreadable
      ? REASONS.unreadableDelete
      : tags.some((t) => uses(t, 'DELETED'))
        ? REASONS.deletedIndex
        : database
          ? REASONS.database
          : null;
  return {
    table: {
      name: basename(path),
      encoding: parsed.encoding,
      recordCount: parsed.header.recordCount,
      fields,
      indexFiles: index,
      memoFile: memo,
      canAppend: appendReason === null,
      appendReason,
      canDelete: deleteReason === null,
      deleteReason,
      notice: database ? REASONS.databaseNotice : null,
    },
    parsed,
    encoder,
    memo: memoPath,
  };
}

export function describeTable(
  path: string,
  encoding: string | null = null,
): EditableTable {
  return openTable(path, encoding).table;
}
