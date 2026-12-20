import { readFileSync, writeFileSync } from 'fs';
import { spawn } from 'child_process';
import { dirname } from 'path';
import { iterateRecords, previewValue } from '../addon';
import { createDecoder } from '../codepages';
import { diskBytes } from '../file-bytes';
import { parseTable } from './dbf-parse';
import { describeTable, encodeValue, encoderFor } from './dbf-edit';
import {
  ascii,
  cdxBytes,
  indexHeader,
  right,
  writeTable,
  type Fixture,
} from './dbf-edit.fixture-spec';

const people: Fixture = {
  codePage: 0x65, // cp866
  fields: [
    { name: 'NAME', type: 'C', length: 40 },
    { name: 'AMOUNT', type: 'N', length: 10, decimals: 2 },
    { name: 'BORN', type: 'D', length: 8 },
    { name: 'ACTIVE', type: 'L', length: 1 },
    { name: 'NOTES', type: 'M', length: 10 },
  ],
  records: [
    [
      ascii('Ivan'),
      right('1.50', 10),
      ascii('19900115'),
      ascii('T'),
      right('', 10),
    ],
  ],
};

function fieldsOf(path: string) {
  const parsed = parseTable('T.DBF', diskBytes(path), null, null, 0, null);
  return {
    parsed,
    field: (name: string) => parsed.header.fields.find((f) => f.name === name)!,
  };
}

function encode(fixture: Fixture, name: string, value: string) {
  const path = writeTable('T.DBF', fixture);
  const { parsed, field } = fieldsOf(path);
  return encodeValue(
    field(name),
    value,
    parsed.header.typeByte,
    encoderFor(parsed.encoding)!,
  );
}

describe('encodeValue', () => {
  it('writes characters in the table code page, padded with spaces', () => {
    const bytes = encode(people, 'NAME', 'Ок');
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x8e, 0xaa]));
    expect(bytes.length).toBe(40);
    expect(bytes.subarray(2).every((b) => b === 0x20)).toBe(true);
  });

  it('refuses text that does not fit or cannot be stored, instead of cutting it', () => {
    expect(() => encode(people, 'NAME', 'x'.repeat(41))).toThrow(
      'Too long for NAME: 41 of 40 bytes',
    );
    expect(() => encode(people, 'NAME', 'цена 5€')).toThrow(
      'NAME: "€" cannot be stored in cp866',
    );
    const utf8: Fixture = { ...people, codePage: 0 };
    const path = writeTable('U.DBF', utf8);
    const parsed = parseTable('U.DBF', diskBytes(path), null, null, 0, 'utf-8');
    const name = parsed.header.fields[0];
    expect(() =>
      encodeValue(name, 'Я'.repeat(21), 0x03, encoderFor('utf-8')!),
    ).toThrow('Too long for NAME: 42 of 40 bytes');
  });

  it('writes numbers right-aligned with the declared decimals and refuses rounding', () => {
    expect(encode(people, 'AMOUNT', '1.5').toString('latin1')).toBe(
      '      1.50',
    );
    expect(encode(people, 'AMOUNT', '-7').toString('latin1')).toBe(
      '     -7.00',
    );
    expect(encode(people, 'AMOUNT', '2.500').toString('latin1')).toBe(
      '      2.50',
    );
    expect(encode(people, 'AMOUNT', '').toString('latin1')).toBe(
      ' '.repeat(10),
    );
    expect(() => encode(people, 'AMOUNT', '1.555')).toThrow(
      'Too many decimals for AMOUNT (2 allowed)',
    );
    expect(() => encode(people, 'AMOUNT', 'abc')).toThrow(
      'AMOUNT is not a number',
    );
    expect(() => encode(people, 'AMOUNT', '1e5')).toThrow(
      'AMOUNT is not a number',
    );
    expect(() => encode(people, 'AMOUNT', '12345678.00')).toThrow(
      'AMOUNT does not fit 10 characters',
    );
  });

  it('writes dates as YYYYMMDD and refuses impossible ones', () => {
    expect(encode(people, 'BORN', '20240229').toString('latin1')).toBe(
      '20240229',
    );
    expect(encode(people, 'BORN', '').toString('latin1')).toBe('        ');
    for (const bad of ['20230229', '2024-01-01', '20241301', '00000000'])
      expect(() => encode(people, 'BORN', bad)).toThrow(
        'BORN is not a valid date (YYYYMMDD)',
      );
  });

  it('writes logical values', () => {
    expect(encode(people, 'ACTIVE', 'true').toString('latin1')).toBe('T');
    expect(encode(people, 'ACTIVE', 'false').toString('latin1')).toBe('F');
    expect(encode(people, 'ACTIVE', '').toString('latin1')).toBe(' ');
    expect(() => encode(people, 'ACTIVE', 'maybe')).toThrow(
      'ACTIVE must be true, false or empty',
    );
  });

  const vfp: Fixture = {
    typeByte: 0x30,
    codePage: 0x03,
    fields: [
      { name: 'ID', type: 'I', length: 4 },
      { name: 'PRICE', type: 'Y', length: 8 },
      { name: 'STAMP', type: 'T', length: 8 },
      { name: 'RATE', type: 'B', length: 8, decimals: 2 },
    ],
    records: [],
  };

  it('writes Visual FoxPro binary numbers and date-times', () => {
    expect(encode(vfp, 'ID', '-5').readInt32LE(0)).toBe(-5);
    expect(() => encode(vfp, 'ID', '2147483648')).toThrow('ID is out of range');
    expect(() => encode(vfp, 'ID', '1.5')).toThrow('ID is not a whole number');
    expect(encode(vfp, 'PRICE', '12.3456').readBigInt64LE(0)).toBe(123456n);
    expect(encode(vfp, 'PRICE', '-0.5').readBigInt64LE(0)).toBe(-5000n);
    expect(() => encode(vfp, 'PRICE', '1.23456')).toThrow(
      'Too many decimals for PRICE (4 allowed)',
    );
    const stamp = encode(vfp, 'STAMP', '2024-01-02 03:04:05');
    expect([stamp.readInt32LE(0), stamp.readInt32LE(4)]).toEqual([
      2460312, 11045000,
    ]);
    expect(encode(vfp, 'STAMP', '').equals(Buffer.alloc(8))).toBe(true);
    expect(() => encode(vfp, 'STAMP', '2024-02-30 00:00:00')).toThrow(
      'STAMP is not a valid date and time (YYYY-MM-DD HH:MM:SS)',
    );
    expect(encode(vfp, 'RATE', '0.1').readDoubleLE(0)).toBe(0.1);
    expect(encode(vfp, 'ID', '').readInt32LE(0)).toBe(0);
  });

  it('reproduces the stored bytes from the value the reader shows, for every editable type', () => {
    const t = Buffer.alloc(8);
    t.writeInt32LE(2460312, 0);
    t.writeInt32LE(11045123, 4);
    const y = Buffer.alloc(8);
    y.writeBigInt64LE(-123456789n);
    const b = Buffer.alloc(8);
    b.writeDoubleLE(1 / 3);
    const i = Buffer.alloc(4);
    i.writeInt32LE(-2147483648);
    const mixed: Fixture = {
      typeByte: 0x30,
      codePage: 0xc9,
      fields: [
        { name: 'NAME', type: 'C', length: 12 },
        { name: 'QTY', type: 'N', length: 6, decimals: 0 },
        { name: 'SUM', type: 'F', length: 12, decimals: 3 },
        { name: 'DAY', type: 'D', length: 8 },
        { name: 'OK', type: 'L', length: 1 },
        { name: 'ID', type: 'I', length: 4 },
        { name: 'PRICE', type: 'Y', length: 8 },
        { name: 'STAMP', type: 'T', length: 8 },
        { name: 'RATE', type: 'B', length: 8 },
      ],
      records: [
        [
          Buffer.from([0xcf, 0xf0, 0xe8, 0x20, 0x41]),
          right('-42', 6),
          right('-1234.500', 12),
          ascii('20001231'),
          ascii('F'),
          i,
          y,
          t,
          b,
        ],
      ],
    };
    const path = writeTable('M.DBF', mixed);
    const { parsed } = fieldsOf(path);
    const bytes = readFileSync(path);
    const header = parsed.header;
    const [{ record }] = [...iterateRecords(bytes, header)];
    const decoder = createDecoder(parsed.encoding);
    for (const field of header.fields) {
      const shown =
        previewValue(field, record, header.typeByte, decoder, null) ?? '';
      const stored = record.subarray(field.offset, field.offset + field.length);
      expect([
        field.name,
        encodeValue(
          field,
          shown,
          header.typeByte,
          encoderFor(parsed.encoding)!,
        ),
      ]).toEqual([field.name, stored]);
    }
  });
});

describe('encoderFor', () => {
  it('writes single-byte code pages and UTF-8, not multi-byte ones', () => {
    expect(
      encoderFor('cp866')!
        .encode('Жук')
        .equals(Buffer.from([0x86, 0xe3, 0xaa])),
    ).toBe(true);
    expect(
      encoderFor('windows-1251')!
        .encode('Жук')
        .equals(Buffer.from([0xc6, 0xf3, 0xea])),
    ).toBe(true);
    expect(
      encoderFor('cp620')!
        .encode('Łódź')
        .equals(Buffer.from([0x9c, 0xa2, 0x64, 0xa6])),
    ).toBe(true);
    expect(encoderFor('utf-8')!.encode('Ж').length).toBe(2);
    expect(encoderFor('shift_jis')).toBeNull();
  });
});

describe('describeTable', () => {
  it('lists fields with what can be edited and why not', () => {
    const table = describeTable(
      writeTable('PEOPLE.DBF', people, { 'PEOPLE.FPT': Buffer.alloc(512) }),
    );
    expect(table).toMatchObject({
      name: 'PEOPLE.DBF',
      encoding: 'cp866',
      recordCount: 1,
      memoFile: 'PEOPLE.FPT',
      indexFiles: [],
      canAppend: true,
      appendReason: null,
    });
    expect(table.fields.map((f) => [f.name, f.editable, f.reason])).toEqual([
      ['NAME', true, null],
      ['AMOUNT', true, null],
      ['BORN', true, null],
      ['ACTIVE', true, null],
      ['NOTES', false, 'Memo and binary fields are read-only'],
    ]);
  });

  it('keeps indexed fields read-only and refuses appends when the table has a structural index', () => {
    const cdx = cdxBytes([
      { name: 'byname', expression: 'UPPER(NAME)+DTOS(born)' },
      { name: 'act', expression: 'ACTIVE', filter: 'AMOUNT > 0' },
    ]);
    const table = describeTable(
      writeTable('PEOPLE.DBF', people, { 'people.cdx': cdx }),
    );
    expect(table.indexFiles).toEqual(['people.cdx']);
    expect(table.fields.map((f) => [f.name, f.reason])).toEqual([
      ['NAME', 'Used by index BYNAME'],
      ['AMOUNT', 'Used by index ACT'],
      ['BORN', 'Used by index BYNAME'],
      ['ACTIVE', 'Used by index ACT'],
      ['NOTES', 'Memo and binary fields are read-only'],
    ]);
    expect(table.canAppend).toBe(false);
    expect(table.appendReason).toBe(
      'Records cannot be added to a table with an index: the index would miss them',
    );
  });

  it('makes every field read-only when an index file cannot be read', () => {
    for (const sibling of ['PEOPLE.NDX', 'PEOPLE.MDX', 'PEOPLE.IDX']) {
      const table = describeTable(
        writeTable('PEOPLE.DBF', people, { [sibling]: Buffer.alloc(512) }),
      );
      expect(table.fields.every((f) => !f.editable)).toBe(true);
      expect(table.fields[0].reason).toBe(
        'This index file cannot be read; fields are read-only',
      );
      expect(table.canAppend).toBe(false);
    }
  });

  it('keeps text read-only in a multi-byte code page, and honours a chosen encoding', () => {
    const table = describeTable(
      writeTable('JP.DBF', { ...people, codePage: 0x13 }),
    );
    expect(table.fields[0]).toMatchObject({
      editable: false,
      reason: 'The code page of this table cannot be written',
    });
    expect(table.fields[1].editable).toBe(true);
    const chosen = describeTable(
      writeTable('X.DBF', { ...people, codePage: 0 }),
      'windows-1251',
    );
    expect(chosen.encoding).toBe('windows-1251');
  });

  it('finds Clipper, FoxPro and dBASE index files with any name in the folder', () => {
    const table = describeTable(
      writeTable('PEOPLE.DBF', people, {
        'CNAME.NTX': indexHeader('ntx', 'UPPER(NAME)'),
        'BYDATE.IDX': indexHeader('idx', 'DTOS(BORN)'),
        'AMT.NDX': indexHeader('ndx', 'AMOUNT'),
        'OTHER.CDX': cdxBytes([{ name: 'act', expression: 'ACTIVE' }]),
      }),
    );
    expect([...table.indexFiles].sort()).toEqual([
      'AMT.NDX',
      'BYDATE.IDX',
      'CNAME.NTX',
      'OTHER.CDX',
    ]);
    expect(table.fields.map((f) => [f.name, f.reason])).toEqual([
      ['NAME', 'Used by index CNAME.NTX'],
      ['AMOUNT', 'Used by index AMT.NDX'],
      ['BORN', 'Used by index BYDATE.IDX'],
      ['ACTIVE', 'Used by index ACT'],
      ['NOTES', 'Memo and binary fields are read-only'],
    ]);
    expect(table.canAppend).toBe(false);
  });

  it('reads the FOR condition of .NTX and .IDX indexes', () => {
    const ntx = indexHeader('ntx', 'UPPER(NAME)');
    ntx.write('ACTIVE .AND. !DELETED()\0', 282, 'latin1');
    const idx = indexHeader('idx', 'DTOS(BORN)');
    idx.write('AMOUNT > 0\0', 236, 'latin1');
    const table = describeTable(
      writeTable('PEOPLE.DBF', people, { 'CNAME.NTX': ntx, 'BYDATE.IDX': idx }),
    );
    expect(table.fields.map((f) => [f.name, f.reason])).toEqual([
      ['NAME', 'Used by index CNAME.NTX'],
      ['AMOUNT', 'Used by index BYDATE.IDX'],
      ['BORN', 'Used by index BYDATE.IDX'],
      ['ACTIVE', 'Used by index CNAME.NTX'],
      ['NOTES', 'Memo and binary fields are read-only'],
    ]);
    expect(table.canDelete).toBe(false);
  });

  it('makes everything read-only when any index in the folder cannot be read', () => {
    for (const name of ['X.NSX', 'Y.MDX', 'Z.NTX']) {
      const bytes =
        name === 'Z.NTX' ? Buffer.from([1, 2, 3]) : Buffer.alloc(512);
      const table = describeTable(
        writeTable('PEOPLE.DBF', people, { [name]: bytes }),
      );
      expect([
        name,
        table.fields.every((f) => !f.editable),
        table.canAppend,
        table.canDelete,
      ]).toEqual([name, true, false, false]);
    }
  });

  it('refuses deleting and restoring when an index depends on the deleted mark', () => {
    for (const tag of [
      { name: 'del', expression: 'DELETED()' },
      { name: 'live', expression: 'NAME', filter: '!DELETED()' },
    ]) {
      const table = describeTable(
        writeTable('PEOPLE.DBF', people, { 'PEOPLE.CDX': cdxBytes([tag]) }),
      );
      expect(table.canDelete).toBe(false);
      expect(table.deleteReason).toBe(
        'Records cannot be deleted or restored here: an index depends on the deleted mark',
      );
    }
    expect(
      describeTable(
        writeTable('PEOPLE.DBF', people, {
          'PEOPLE.CDX': cdxBytes([{ name: 'n', expression: 'NAME' }]),
        }),
      ).canDelete,
    ).toBe(true);
  });

  it('keeps tables of a Visual FoxPro database container from deleting past its rules', () => {
    const path = writeTable('PEOPLE.DBF', { ...people, typeByte: 0x30 });
    const bytes = readFileSync(path);
    bytes[28] |= 0x04;
    writeFileSync(path, bytes);
    const table = describeTable(path);
    expect(table.canDelete).toBe(false);
    expect(table.deleteReason).toBe(
      'This table belongs to a database container: delete records in the program that owns it',
    );
    expect(table.notice).toBe(
      'This table belongs to a database container: its field rules and triggers are not run here',
    );
  });

  it('allows binary numbers only in Visual FoxPro tables with their exact widths', () => {
    const dbase5: Fixture = {
      typeByte: 0x8b,
      fields: [
        { name: 'BLOB', type: 'B', length: 10 },
        { name: 'SMALL', type: 'I', length: 2 },
      ],
      records: [],
    };
    expect(
      describeTable(writeTable('D5.DBF', dbase5)).fields.map((f) => f.reason),
    ).toEqual([
      'Memo and binary fields are read-only',
      'Memo and binary fields are read-only',
    ]);
    const vfp: Fixture = {
      typeByte: 0x30,
      codePage: 0x03,
      fields: [
        { name: 'ID', type: 'I', length: 4 },
        { name: 'WIDE', type: 'I', length: 8 },
      ],
      records: [],
    };
    expect(
      describeTable(writeTable('V.DBF', vfp)).fields.map((f) => f.editable),
    ).toEqual([true, false]);
  });

  it('refuses to write a table whose field lengths do not add up to the record length', () => {
    const path = writeTable('LONG.DBF', { ...people, records: [] });
    const bytes = readFileSync(path);
    bytes.writeUInt16LE(bytes.readUInt16LE(10) + 5, 10);
    writeFileSync(path, bytes);
    const table = describeTable(path);
    expect(
      table.fields.every(
        (f) => f.reason === 'This table format cannot be written',
      ),
    ).toBe(true);
    expect(table.canAppend).toBe(false);
  });

  it('refuses dBASE IV tables marked encrypted or in an unfinished transaction', () => {
    for (const at of [14, 15]) {
      const path = writeTable('E.DBF', people);
      const bytes = readFileSync(path);
      bytes[at] = 1;
      writeFileSync(path, bytes);
      const table = describeTable(path);
      expect([
        at,
        table.fields[0].reason,
        table.canAppend,
        table.canDelete,
      ]).toEqual([at, 'This table format cannot be written', false, false]);
    }
  });

  it('guards national-letter field names used by an index', () => {
    const cp866 = encoderFor('cp866')!;
    const name = cp866.encode('ЦЕНА').toString('latin1');
    const fixture: Fixture = {
      codePage: 0x65,
      fields: [
        { name, type: 'N', length: 8, decimals: 2 },
        { name: 'KOD', type: 'C', length: 4 },
      ],
      records: [],
    };
    const table = describeTable(
      writeTable('P.DBF', fixture, {
        'P.CDX': cdxBytes([
          { name: 'cena', expression: 'STR(' + name + ',8,2)' },
        ]),
      }),
    );
    expect(table.fields.map((f) => [f.name, f.editable])).toEqual([
      ['ЦЕНА', false],
      ['KOD', true],
    ]);
  });

  it('says a locked table is open in another program, without its folder', async () => {
    const path = writeTable('LOCKED.DBF', people);
    if (process.platform === 'win32') {
      // What USE EXCLUSIVE in Clipper or dBASE does: no sharing at all while the program has it open.
      const holder = spawn('powershell.exe', [
        '-NoProfile',
        '-Command',
        `$f=[IO.File]::Open('${path}','Open','ReadWrite','None'); 'ready'; Start-Sleep 20`,
      ]);
      try {
        await new Promise<void>((resolve, reject) => {
          holder.stdout.on(
            'data',
            (d: Buffer) => d.toString().includes('ready') && resolve(),
          );
          holder.on('error', reject);
        });
        expect(() => describeTable(path)).toThrow(
          /^The table is open exclusively in another program$/,
        );
      } finally {
        holder.kill();
        await new Promise((resolve) => holder.on('exit', resolve));
      }
    }
    writeFileSync(path, Buffer.from('not a table at all'));
    let message = '';
    try {
      describeTable(path);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^LOCKED\.DBF: /);
    expect(message).not.toContain(dirname(path));
  });
});
