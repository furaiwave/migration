import { Buffer } from 'node:buffer';
import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { iterateRecords, parseDbfBuffer } from '../addon';
import { diskBytes } from '../file-bytes';
import { openMemo } from '../memo';
import { SESSION_ROOT } from './dbf-upload';

function table(recordCount = 2) {
  const headerLength = 65;
  const bytes = Buffer.alloc(headerLength + 6);
  bytes[0] = 3;
  bytes.writeUInt32LE(recordCount, 4);
  bytes.writeUInt16LE(headerLength, 8);
  bytes.writeUInt16LE(3, 10);
  bytes.write('ID', 32);
  bytes.write('C', 43);
  bytes[48] = 2;
  bytes[64] = 0x0d;
  bytes.write(' ab*cd', headerLength);
  return bytes;
}

test('disk-backed scans keep live/deleted records and their original positions', () => {
  mkdirSync(SESSION_ROOT, { recursive: true });
  const folder = mkdtempSync(path.join(SESSION_ROOT, 'dbf-reader-test-'));
  const file = path.join(folder, 'table.dbf');
  try {
    writeFileSync(file, table());
    const source = diskBytes(file);
    const parsed = parseDbfBuffer(source, 20);
    expect(parsed.liveRecords).toBe(1);
    expect(parsed.preview).toEqual([['ab']]);
    const deleted = [...iterateRecords(source, parsed.header, 'deleted')];
    expect(deleted).toEqual([{ recno: 2, record: Buffer.from('*cd') }]);
  } finally {
    unlinkSync(file);
    rmdirSync(folder);
  }
});

test('understated counts, truncated records and partial memos fail without a partial preview', () => {
  expect(() => parseDbfBuffer(table(3), 0)).toThrow('truncated');
  expect(() => parseDbfBuffer(table(1), 0)).toThrow(
    'beyond its declared record count',
  );
  const bytes = Buffer.alloc(522);
  bytes.writeUInt16BE(512, 6);
  bytes.writeUInt32BE(4, 516);
  expect(() => openMemo(bytes, 'fpt').read(1)).toThrow('ended unexpectedly');
});
