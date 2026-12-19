import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** Test-only builder of small DBF tables written to a temp folder. */
export interface FixtureField {
  readonly name: string;
  readonly type: string;
  readonly length: number;
  readonly decimals?: number;
  /** VFP descriptor flags: 0x01 system, 0x02 nullable, 0x04 binary, 0x0C auto-increment. */
  readonly flags?: number;
}

export interface Fixture {
  readonly typeByte?: number;
  readonly codePage?: number;
  readonly fields: readonly FixtureField[];
  /** Raw cell bytes per field; a record starting with null is marked deleted. */
  readonly records: readonly (readonly (Buffer | null)[])[];
}

export function dbfBytes(fixture: Fixture): Buffer {
  const typeByte = fixture.typeByte ?? 0x03;
  const vfp = typeByte === 0x30 || typeByte === 0x31 || typeByte === 0x32;
  const headerLength = 32 + fixture.fields.length * 32 + 1 + (vfp ? 263 : 0);
  const recordLength = 1 + fixture.fields.reduce((sum, f) => sum + f.length, 0);
  const out = Buffer.alloc(
    headerLength + fixture.records.length * recordLength + 1,
    0x20,
  );
  out.fill(0, 0, headerLength);
  out[0] = typeByte;
  out[1] = 99;
  out[2] = 1;
  out[3] = 1;
  out.writeUInt32LE(fixture.records.length, 4);
  out.writeUInt16LE(headerLength, 8);
  out.writeUInt16LE(recordLength, 10);
  out[29] = fixture.codePage ?? 0;
  let offset = 1;
  fixture.fields.forEach((f, i) => {
    const at = 32 + i * 32;
    out.write(f.name, at, 'latin1');
    out[at + 11] = f.type.charCodeAt(0);
    out.writeUInt32LE(offset, at + 12);
    out[at + 16] = f.length;
    out[at + 17] = f.decimals ?? 0;
    out[at + 18] = f.flags ?? 0;
    offset += f.length;
  });
  out[32 + fixture.fields.length * 32] = 0x0d;
  fixture.records.forEach((cells, r) => {
    let at = headerLength + r * recordLength;
    const deleted = cells[0] === null;
    out[at++] = deleted ? 0x2a : 0x20;
    fixture.fields.forEach((f, i) => {
      const cell = cells[deleted ? i + 1 : i] ?? Buffer.alloc(0);
      const padded = Buffer.alloc(f.length, 0x20);
      cell.copy(padded, 0, 0, f.length);
      padded.copy(out, at);
      at += f.length;
    });
  });
  out[out.length - 1] = 0x1a;
  return out;
}

/** Writes the table (and optional side files) into a fresh folder; returns the table path. */
export function writeTable(
  name: string,
  fixture: Fixture,
  siblings: Readonly<Record<string, Buffer>> = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'dbf-edit-'));
  const file = join(dir, name);
  writeFileSync(file, dbfBytes(fixture));
  for (const [sibling, bytes] of Object.entries(siblings))
    writeFileSync(join(dir, sibling), bytes);
  return file;
}

export const ascii = (text: string) => Buffer.from(text, 'latin1');
export const right = (text: string, length: number) =>
  ascii(text.padStart(length, ' '));

/** A minimal compact .CDX holding only tag headers (no keys): enough for the tag list reader. */
export function cdxBytes(
  tags: readonly { name: string; expression: string; filter?: string }[],
): Buffer {
  const keyLength = 10;
  const sorted = [...tags].sort((a, b) => a.name.localeCompare(b.name));
  const out = Buffer.alloc(1536 + sorted.length * 1024);
  out.writeInt32LE(1024, 0);
  out.writeUInt16LE(keyLength, 12);
  out[14] = 0x60;
  const leaf = out.subarray(1024, 1536);
  leaf.writeUInt16LE(3, 0);
  leaf.writeUInt16LE(sorted.length, 2);
  leaf.writeUInt32LE(0xffff, 14);
  leaf[18] = 0x0f;
  leaf[19] = 0x0f;
  leaf[20] = 16;
  leaf[21] = 4;
  leaf[22] = 4;
  leaf[23] = 3;
  let keyEnd = 512;
  sorted.forEach((tag, i) => {
    const at = 1536 + i * 1024;
    const name = tag.name.toUpperCase();
    const packed = at | ((keyLength - name.length) << 20);
    leaf[24 + i * 3] = packed & 0xff;
    leaf[25 + i * 3] = (packed >> 8) & 0xff;
    leaf[26 + i * 3] = (packed >> 16) & 0xff;
    keyEnd -= name.length;
    leaf.write(name, keyEnd, 'latin1');
    out[at + 14] = 0x20;
    const expression = Buffer.from(tag.expression + '\0', 'latin1');
    const filter = Buffer.from((tag.filter ?? '') + '\0', 'latin1');
    out.writeUInt16LE(expression.length, at + 510);
    out.writeUInt16LE(tag.filter ? filter.length : 0, at + 506);
    expression.copy(out, at + 512);
    if (tag.filter) filter.copy(out, at + 512 + expression.length);
  });
  return out;
}

/** A Clipper .NTX, FoxPro .IDX or dBASE .NDX header holding only the key expression (latin1 bytes). */
export function indexHeader(
  kind: 'ntx' | 'idx' | 'ndx',
  expression: string,
): Buffer {
  const out = Buffer.alloc(1024);
  const at = { ntx: 22, idx: 16, ndx: 24 }[kind];
  out.write(expression + '\0', at, 'latin1');
  return out;
}
