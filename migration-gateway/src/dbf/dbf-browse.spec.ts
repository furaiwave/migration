import { parseTable } from './dbf-parse';
import {
  browseTable,
  BrowseCancelledError,
  letterOf,
  type BrowseQuery,
} from './dbf-browse';
import type { DbfSource } from '../types/dbf-session.types';

interface Column {
  readonly name: string;
  readonly type: 'C' | 'N' | 'D' | 'L';
  readonly length: number;
  readonly decimals?: number;
}

/** A dBASE III table in UTF-8; a leading '*' in the first value marks the record deleted. */
function dbf(
  columns: readonly Column[],
  records: readonly (readonly string[])[],
): Buffer {
  const headerLength = 32 + columns.length * 32 + 1;
  const recordLength = 1 + columns.reduce((sum, c) => sum + c.length, 0);
  const buffer = Buffer.alloc(
    headerLength + records.length * recordLength + 1,
    0x20,
  );
  buffer.fill(0, 0, headerLength);
  buffer[0] = 0x03;
  buffer.writeUInt32LE(records.length, 4);
  buffer.writeUInt16LE(headerLength, 8);
  buffer.writeUInt16LE(recordLength, 10);
  columns.forEach((c, i) => {
    const at = 32 + i * 32;
    buffer.write(c.name, at, 'ascii');
    buffer[at + 11] = c.type.charCodeAt(0);
    buffer[at + 16] = c.length;
    buffer[at + 17] = c.decimals ?? 0;
  });
  buffer[headerLength - 1] = 0x0d;
  records.forEach((values, r) => {
    let at = headerLength + r * recordLength;
    const deleted = values[0]?.startsWith('*');
    buffer[at++] = deleted ? 0x2a : 0x20;
    columns.forEach((c, i) => {
      let value = values[i] ?? '';
      if (i === 0 && deleted) value = value.slice(1);
      const bytes = Buffer.from(value, 'utf8');
      const cell = Buffer.alloc(c.length, 0x20);
      if (c.type === 'N')
        bytes.copy(cell, Math.max(0, c.length - bytes.length));
      else bytes.copy(cell, 0, 0, c.length);
      cell.copy(buffer, at);
      at += c.length;
    });
  });
  buffer[buffer.length - 1] = 0x1a;
  return buffer;
}

const COLUMNS: readonly Column[] = [
  { name: 'NAME', type: 'C', length: 40 },
  { name: 'AMOUNT', type: 'N', length: 10, decimals: 2 },
  { name: 'BORN', type: 'D', length: 8 },
  { name: 'ACTIVE', type: 'L', length: 1 },
];

const RECORDS: readonly (readonly string[])[] = [
  ['Ярослав', '1.5', '19900115', 'T'],
  ['*Видалений', '999', '20000101', 'T'],
  ['Євген', '-10', '19851231', 'F'],
  ['Ігор', '1.25', '20240301', 'T'],
  ['ёлка', '-5', '20240315', 'F'],
  ['Борис', '', '', ' '],
  ['«Альфа» ТОВ', '100', '19700101', 'T'],
  ['Елена', '3', '20010203', 'F'],
  ['2-й склад', '0', '20240310', 'T'],
  ['Andrew', '12', '19991231', 'F'],
];

function open(records = RECORDS) {
  const bytes = dbf(COLUMNS, records);
  const result = parseTable('PEOPLE.DBF', bytes, null, null, 0, 'utf-8');
  const source: DbfSource = { dbf: bytes, memo: null, index: null };
  const query = (
    q: Partial<BrowseQuery> = {},
    signal = new AbortController().signal,
  ) =>
    browseTable(
      result,
      source,
      {
        offset: 0,
        limit: 100,
        search: '',
        column: null,
        sort: null,
        desc: false,
        letter: null,
        letterColumn: null,
        locale: 'uk',
        ...q,
      },
      signal,
    );
  return { query };
}

const names = (
  rows: readonly { values: Readonly<Record<string, string | null>> }[],
) => rows.map((r) => r.values.NAME);

describe('browseTable', () => {
  it('pages through live records and keeps RECNO() of the file', async () => {
    const { query } = open();
    const first = await query({ limit: 3 });
    expect(first.total).toBe(9);
    expect(first.tableTotal).toBe(9);
    expect(names(first.rows)).toEqual(['Ярослав', 'Євген', 'Ігор']);
    expect(first.rows.map((r) => r.recno)).toEqual([1, 3, 4]);

    const last = await query({ offset: 8, limit: 3 });
    expect(names(last.rows)).toEqual(['Andrew']);
    expect(last.rows[0].recno).toBe(10);
    expect((await query({ offset: 50 })).rows).toEqual([]);
  });

  it('searches every column case-insensitively, with ё matching е', async () => {
    const { query } = open();
    expect(names((await query({ search: 'ЕЛ' })).rows)).toEqual([
      'ёлка',
      'Елена',
    ]);
    // Dates are matched the way the grid shows them.
    expect(names((await query({ search: '2024-03' })).rows)).toEqual([
      'Ігор',
      'ёлка',
      '2-й склад',
    ]);
    // Deleted records are never found.
    expect((await query({ search: 'видал' })).total).toBe(0);
  });

  it('searches a single column when one is chosen', async () => {
    const { query } = open();
    expect(
      names((await query({ search: '1', column: 'AMOUNT' })).rows),
    ).toEqual(['Ярослав', 'Євген', 'Ігор', '«Альфа» ТОВ', 'Andrew']);
    expect((await query({ search: '1', column: 'NAME' })).total).toBe(0);
  });

  it('sorts numbers by value, negatives and decimals included, empty values last', async () => {
    const { query } = open();
    const asc = await query({ sort: 'AMOUNT' });
    expect(asc.rows.map((r) => r.values.AMOUNT)).toEqual([
      '-10.00'.replace('.00', ''),
      '-5',
      '0',
      '1.25',
      '1.5',
      '3',
      '12',
      '100',
      '',
    ]);
    const desc = await query({ sort: 'AMOUNT', desc: true });
    expect(desc.rows.map((r) => r.values.AMOUNT)).toEqual([
      '100',
      '12',
      '3',
      '1.5',
      '1.25',
      '0',
      '-5',
      '-10',
      '',
    ]);
  });

  it('sorts text in the alphabet of the client language', async () => {
    const { query } = open();
    // Ukrainian order: Є after Е, І after И; Cyrillic before Latin.
    const uk = await query({ sort: 'NAME' });
    expect(names(uk.rows)).toEqual([
      '«Альфа» ТОВ',
      '2-й склад',
      'Борис',
      'Елена',
      'ёлка',
      'Євген',
      'Ігор',
      'Ярослав',
      'Andrew',
    ]);
    const en = await query({ sort: 'NAME', locale: 'en' });
    expect(names(en.rows).slice(0, 3)).toEqual([
      '«Альфа» ТОВ',
      '2-й склад',
      'Andrew',
    ]);
    const desc = await query({ sort: 'NAME', desc: true });
    expect(names(desc.rows)).toEqual([...names(uk.rows)].reverse());
  });

  it('sorts dates chronologically and keeps invalid ones last', async () => {
    const { query } = open();
    const rows = (await query({ sort: 'BORN' })).rows;
    expect(rows.map((r) => r.values.BORN)).toEqual([
      '19700101',
      '19851231',
      '19900115',
      '19991231',
      '20010203',
      '20240301',
      '20240310',
      '20240315',
      '',
    ]);
  });

  it('counts first letters and filters by one of them over the whole table', async () => {
    const { query } = open();
    const all = await query({ sort: 'NAME', letterColumn: 'NAME' });
    expect(all.letters).toEqual([
      { letter: '0-9', count: 1 },
      { letter: 'А', count: 1 },
      { letter: 'Б', count: 1 },
      { letter: 'Е', count: 1 },
      { letter: 'Ё', count: 1 },
      { letter: 'Є', count: 1 },
      { letter: 'І', count: 1 },
      { letter: 'Я', count: 1 },
      { letter: 'A', count: 1 },
    ]);
    const a = await query({ sort: 'NAME', letterColumn: 'NAME', letter: 'А' });
    expect(names(a.rows)).toEqual(['«Альфа» ТОВ']);
    expect(a.total).toBe(1);
    // The buckets stay complete while one is selected, so the user can switch.
    expect(a.letters).toEqual(all.letters);

    const searched = await query({ search: 'а', letterColumn: 'NAME' });
    expect(searched.letters?.map((l) => l.letter)).toEqual([
      '0-9',
      'А',
      'Е',
      'Ё',
      'Я',
    ]);
  });

  it('puts letters in buckets the way people look them up', () => {
    expect(letterOf('«Альфа»', 'uk')).toBe('А');
    expect(letterOf('  "quoted"', 'en')).toBe('Q');
    expect(letterOf('42 street', 'en')).toBe('0-9');
    expect(letterOf('---', 'en')).toBe('#');
    expect(letterOf('ïgor', 'fr')).toBe('Ï');
  });

  it('rejects unknown columns', async () => {
    const { query } = open();
    await expect(query({ sort: 'NOPE' })).rejects.toThrow(
      'Unknown column: NOPE',
    );
  });

  it('stops a scan nobody waits for any more', async () => {
    const many = Array.from({ length: 200_000 }, (_, i) => [
      'Name ' + i,
      String(i % 977),
      '20240101',
      'T',
    ]);
    const { query } = open(many);
    const controller = new AbortController();
    const pending = query(
      { search: 'name 1999', sort: 'AMOUNT' },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(BrowseCancelledError);
    // A later request for the same thing starts over and completes.
    const done = await query({ search: 'name 1999', sort: 'AMOUNT' });
    // 'Name 1999', 'Name 19990'…'Name 19999' and 'Name 199900'…'Name 199999'.
    expect(done.total).toBe(111);
  });

  it('serves repeated windows of a sorted result from the cache', async () => {
    const many = Array.from({ length: 50_000 }, (_, i) => [
      'Name ' + ((i * 7919) % 50_000),
      String(i),
      '20240101',
      'T',
    ]);
    const { query } = open(many);
    const first = await query({ sort: 'NAME', limit: 2 });
    expect(names(first.rows)).toEqual(['Name 0', 'Name 1']);
    const later = await query({ sort: 'NAME', offset: 49_998, limit: 5 });
    expect(names(later.rows)).toEqual(['Name 49998', 'Name 49999']);
    expect(later.total).toBe(50_000);
  });
  it('matches a reference sort on many random rows, both directions', async () => {
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const words = [
      'Іван',
      'Євген',
      'Олена',
      'ёж',
      'Ель',
      'Анна',
      'Bob',
      'ґанок',
    ];
    const rows = Array.from({ length: 12_000 }, (_, i) => [
      i % 97 === 0
        ? ''
        : words[Math.floor(random() * words.length)] +
          ' ' +
          Math.floor(random() * 500),
      i % 89 === 0 ? '' : String(Math.round((random() - 0.5) * 2e6) / 100),
      '20240101',
      'T',
    ]);
    const { query } = open(rows);
    const collator = new Intl.Collator('uk', {
      numeric: true,
      sensitivity: 'base',
    });
    const live = rows.map((r, i) => ({
      name: r[0],
      amount: r[1],
      recno: i + 1,
    }));
    const byName = (desc: boolean) =>
      [...live].sort((a, b) =>
        !a.name || !b.name
          ? Number(!a.name) - Number(!b.name) || a.recno - b.recno
          : collator.compare(a.name, b.name) * (desc ? -1 : 1) ||
            a.recno - b.recno,
      );
    const byAmount = (desc: boolean) =>
      [...live].sort((a, b) =>
        !a.amount || !b.amount
          ? Number(!a.amount) - Number(!b.amount) || a.recno - b.recno
          : (Number(a.amount) - Number(b.amount)) * (desc ? -1 : 1) ||
            a.recno - b.recno,
      );
    const all = async (q: Partial<BrowseQuery>) => {
      const out: number[] = [];
      for (let offset = 0; offset < rows.length; offset += 500)
        out.push(
          ...(await query({ ...q, offset, limit: 500 })).rows.map(
            (r) => r.recno,
          ),
        );
      return out;
    };
    for (const desc of [false, true]) {
      expect(await all({ sort: 'NAME', desc })).toEqual(
        byName(desc).map((r) => r.recno),
      );
      expect(await all({ sort: 'AMOUNT', desc })).toEqual(
        byAmount(desc).map((r) => r.recno),
      );
    }
  });
});
