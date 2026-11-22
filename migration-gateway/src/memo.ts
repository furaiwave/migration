import { readBytes, readChunks, type ByteSource } from './file-bytes';
/**
 * Readers for the side files that hold memo field contents.
 *
 *   .FPT (FoxPro / Visual FoxPro)
 *     header: 0..3 next free block (uint32 BE), 6..7 block size (uint16 BE)
 *     block:  0..3 type (uint32 BE: 0 picture, 1 text, 2 object), 4..7 length (uint32 BE), data
 *
 *   .DBT (dBASE)
 *     dBASE III: 512-byte blocks, text runs until a 0x1A terminator
 *     dBASE IV:  block size at 20..21 (uint16 LE); a block starts with FF FF 08 00
 *                followed by its length (uint32 LE, the 8 header bytes included)
 *
 * The DBF record stores the starting block number: 10 ASCII digits, or uint32 LE in 4-byte fields.
 */

import type { TextDecoderLike } from './codepages';
import { plural } from './plural';

export type MemoFormat = 'fpt' | 'dbt';

export interface MemoReader {
  readonly format: MemoFormat;
  /** Raw contents of the memo that starts at `block`, or null when the pointer is empty/out of range. */
  read(block: number): Buffer | null;
}

const DBT_DEFAULT_BLOCK = 512;
const DBT4_SIGNATURE = 0x0008ffff; // FF FF 08 00 read as uint32 LE
const MEMO_TERMINATOR = 0x1a;

export function memoFormatOf(fileName: string): MemoFormat | null {
  if (/\.fpt$/i.test(fileName)) return 'fpt';
  if (/\.dbt$/i.test(fileName)) return 'dbt';
  return null;
}

export function openMemo(source: ByteSource, format: MemoFormat): MemoReader {
  if (source.length < 512)
    throw new Error(
      `Memo file is too small: ${source.length} ${plural(source.length, 'byte', 'bytes')}`,
    );
  return format === 'fpt' ? openFpt(source) : openDbt(source);
}

// A memo is decoded as one destination value. Fail explicitly above this bound.
const MAX_MEMO_BYTES = 64 * 1024 * 1024;

function memoBytes(source: ByteSource, start: number, length: number): Buffer {
  if (length > MAX_MEMO_BYTES)
    throw new Error('A single memo exceeds the 64 MiB value limit');
  return readBytes(source, start, length);
}

function openFpt(source: ByteSource): MemoReader {
  const blockSize =
    readBytes(source, 6, 2).readUInt16BE(0) || DBT_DEFAULT_BLOCK;
  return {
    format: 'fpt',
    read(block) {
      const start = block * blockSize;
      if (block <= 0 || start + 8 > source.length) return null;
      const length = readBytes(source, start + 4, 4).readUInt32BE(0);
      return memoBytes(source, start + 8, length);
    },
  };
}

function openDbt(source: ByteSource): MemoReader {
  const declared = readBytes(source, 20, 2).readUInt16LE(0);
  const blockSize =
    declared > 0 && declared % 64 === 0 ? declared : DBT_DEFAULT_BLOCK;
  return {
    format: 'dbt',
    read(block) {
      const start = block * blockSize;
      if (block <= 0 || start >= source.length) return null;
      if (start + 8 <= source.length) {
        const header = readBytes(source, start, 8);
        if (header.readUInt32LE(0) === DBT4_SIGNATURE) {
          const length = header.readUInt32LE(4);
          if (length < 8) throw new Error('Invalid DBT memo length');
          return memoBytes(source, start + 8, length - 8);
        }
      }
      const available = Math.min(source.length - start, MAX_MEMO_BYTES + 1);
      let used = 0;
      for (const chunk of readChunks(source, start, available, 64 * 1024)) {
        const end = chunk.indexOf(MEMO_TERMINATOR);
        if (end >= 0) return memoBytes(source, start, used + end);
        used += chunk.length;
      }
      throw new Error(
        'DBT memo is incomplete or exceeds the 64 MiB value limit',
      );
    },
  };
}

/** Starting block number stored in a memo field of a DBF record; 0 means "no memo". */
export function memoBlockOf(slice: Buffer): number {
  if (slice.length === 4) return slice.readUInt32LE(0);
  const n = Number(slice.toString('latin1').trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** The memo reader has already removed the file-format delimiter. */
export function decodeMemoText(decoder: TextDecoderLike, data: Buffer): string {
  return decoder.decode(data);
}

/** Field types whose record bytes are a memo pointer. 'B' is one only outside Visual FoxPro. */
export function isMemoField(type: string, isVfp: boolean): boolean {
  return (
    type === 'M' || type === 'G' || type === 'P' || (type === 'B' && !isVfp)
  );
}

export const isTextMemo = (type: string): boolean => type === 'M';

export const VFP_TYPE_BYTES: ReadonlySet<number> = new Set([0x30, 0x31, 0x32]);
