import { createHash } from 'crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  appendFileSync,
  readFileSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { spawn } from 'child_process';
import { ConflictException } from '@nestjs/common';
import { setDbfFiles } from '../dbf-files';
import {
  LOCKED,
  TABLE_LOCKED,
  appendRecord,
  readRows,
  setDeleted,
  startEditing,
  updateRecord,
} from './dbf-write';
import {
  ascii,
  cdxBytes,
  right,
  writeTable,
  type Fixture,
} from './dbf-edit.fixture-spec';

const people: Fixture = {
  codePage: 0x65,
  fields: [
    { name: 'NAME', type: 'C', length: 10 },
    { name: 'AMOUNT', type: 'N', length: 8, decimals: 2 },
    { name: 'ACTIVE', type: 'L', length: 1 },
  ],
  records: [
    [ascii('Ann'), right('1.50', 8), ascii('T')],
    [null, ascii('Bob'), right('2.00', 8), ascii('F')],
    [ascii('Cid'), right('', 8), ascii(' ')],
  ],
};

let backups: string;
beforeEach(() => {
  backups = join(mkdtempSync(join(tmpdir(), 'dbf-backups-')), 'backups');
  setDbfFiles({ resolve: () => null }, backups);
});
afterEach(() => setDbfFiles(null));

const HEADER = 32 + 3 * 32 + 1;
const RECORD = 1 + 10 + 8 + 1;
const sha1 = (bytes: Buffer) => createHash('sha1').update(bytes).digest('hex');
const recordBytes = (file: Buffer, recno: number) =>
  file.subarray(HEADER + (recno - 1) * RECORD, HEADER + recno * RECORD);
const all = {
  offset: 0,
  limit: 100,
  search: '',
  column: null,
  deleted: 'all' as const,
};

/** Byte positions where two buffers differ. */
function changed(a: Buffer, b: Buffer): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] !== b[i]) out.push(i);
  return out;
}

describe('readRows', () => {
  it('lets the event loop run while scanning a large table (the gateway shares the desktop main process)', async () => {
    const big: Fixture = {
      fields: [{ name: 'N', type: 'C', length: 8 }],
      records: Array.from({ length: 150000 }, (_, i) => [ascii(String(i))]),
    };
    const path = writeTable('BIG.DBF', big);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const result = await readRows(path, { ...all, search: '149999' });
    clearInterval(timer);
    expect(result.rows.map((r) => r.recno)).toEqual([150000]);
    expect(ticks).toBeGreaterThan(0);
  });

  it('pages through records with their deleted mark and a version of their bytes', async () => {
    const path = writeTable('P.DBF', people);
    const file = readFileSync(path);
    const result = await readRows(path, all);
    expect(result.total).toBe(3);
    expect(result.rows.map((r) => [r.recno, r.deleted, r.values.NAME])).toEqual(
      [
        [1, false, 'Ann'],
        [2, true, 'Bob'],
        [3, false, 'Cid'],
      ],
    );
    expect(result.rows[0].version).toBe(sha1(recordBytes(file, 1)));
    expect(
      (await readRows(path, { ...all, deleted: 'live' })).rows.map(
        (r) => r.recno,
      ),
    ).toEqual([1, 3]);
    expect(
      (await readRows(path, { ...all, deleted: 'deleted' })).rows.map(
        (r) => r.recno,
      ),
    ).toEqual([2]);
    expect(
      (await readRows(path, { ...all, search: 'ci' })).rows.map((r) => r.recno),
    ).toEqual([3]);
    expect(
      (await readRows(path, { ...all, search: '2.00', column: 'NAME' })).total,
    ).toBe(0);
    expect(await readRows(path, { ...all, offset: 1, limit: 1 })).toMatchObject(
      {
        total: 3,
        rows: [{ recno: 2 }],
      },
    );
  });
});

/** Runs `work` while a separate program (PowerShell) holds a byte-range lock on the table. */
async function lockedByAnotherProgram(
  path: string,
  offset: number,
  length: number,
  work: () => Promise<void>,
): Promise<void> {
  const holder = spawn('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$f=[IO.File]::Open('${path}','Open','ReadWrite','ReadWrite'); $f.Lock(${offset},${length}); 'ready'; Start-Sleep 30`,
  ]);
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on(
        'data',
        (d: Buffer) => d.toString().includes('ready') && resolve(),
      );
      holder.on('error', reject);
    });
    await work();
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.on('exit', resolve));
  }
}

describe('record locks of the programs that share the table', () => {
  const windows = process.platform === 'win32' ? it : it.skip;

  windows(
    'refuses to change a record another program has locked, whichever lock scheme it uses',
    async () => {
      // Clipper/COMIX, Clipper 5.3/Harbour, FoxPro, Visual FoxPro with a structural index.
      for (const offset of [
        1_000_000_002,
        4_000_000_002,
        0x40000000 + HEADER + RECORD,
        0x7ffffffe - 2,
      ]) {
        const path = writeTable(`L${offset}.DBF`, people);
        const before = readFileSync(path);
        await lockedByAnotherProgram(path, offset, 1, async () => {
          const change = updateRecord(path, {
            recno: 2,
            version: sha1(recordBytes(before, 2)),
            values: { AMOUNT: '9' },
          });
          await expect(change).rejects.toThrow(ConflictException);
          await expect(change).rejects.toThrow(LOCKED);
          await expect(
            setDeleted(path, {
              recno: 2,
              version: sha1(recordBytes(before, 2)),
              // Bob is deleted in the fixture: restoring him is the change.
              deleted: false,
            }),
          ).rejects.toThrow(LOCKED);
        });
        expect(readFileSync(path).equals(before)).toBe(true);
      }
    },
    60000,
  );

  windows(
    'still changes the other records, and the locked one once it is released',
    async () => {
      const path = writeTable('FREE.DBF', people);
      const before = readFileSync(path);
      await lockedByAnotherProgram(path, 1_000_000_001, 1, async () => {
        await updateRecord(path, {
          recno: 2,
          version: sha1(recordBytes(before, 2)),
          values: { AMOUNT: '9' },
        });
      });
      expect(
        (
          await updateRecord(path, {
            recno: 1,
            version: sha1(recordBytes(before, 1)),
            values: { AMOUNT: '8' },
          })
        ).values.AMOUNT,
      ).toBe('8.00');
    },
    30000,
  );

  windows(
    'refuses to add a record while another program has locked the whole table',
    async () => {
      const path = writeTable('FLOCK.DBF', people);
      const before = readFileSync(path);
      // FLOCK() in Clipper: one billion bytes from 1 000 000 001.
      await lockedByAnotherProgram(
        path,
        1_000_000_001,
        1_000_000_000,
        async () => {
          await expect(
            appendRecord(path, { values: { NAME: 'Dan' } }),
          ).rejects.toThrow(TABLE_LOCKED);
        },
      );
      expect(readFileSync(path).equals(before)).toBe(true);
    },
    30000,
  );
});

describe('updateRecord', () => {
  it('writes only the changed field of that record and the header date', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    const row = await updateRecord(path, {
      recno: 3,
      version: sha1(recordBytes(before, 3)),
      values: { AMOUNT: '7.25', NAME: 'Cid' },
    });
    const after = readFileSync(path);
    const start = HEADER + 2 * RECORD + 1 + 10;
    const today = new Date();
    expect(changed(before, after).filter((i) => i > 3)).toEqual(
      [...Array(8).keys()]
        .map((i) => start + i)
        .filter((i) => before[i] !== after[i]),
    );
    expect(after.subarray(start, start + 8).toString('latin1')).toBe(
      '    7.25',
    );
    expect([after[1], after[2], after[3]]).toEqual([
      today.getFullYear() - 1900,
      today.getMonth() + 1,
      today.getDate(),
    ]);
    expect(row).toMatchObject({
      recno: 3,
      deleted: false,
      values: { NAME: 'Cid', AMOUNT: '7.25' },
      version: sha1(recordBytes(after, 3)),
    });
  });

  it('writes nothing, and makes no backup, when no value changed', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    await updateRecord(path, {
      recno: 1,
      version: sha1(recordBytes(before, 1)),
      values: { NAME: 'Ann', AMOUNT: '1.50' },
    });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(backups)).toBe(false);
  });

  it('refuses a record that changed since it was read, and leaves the file alone', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    await expect(
      updateRecord(path, {
        recno: 1,
        version: sha1(Buffer.from('old')),
        values: { NAME: 'Zed' },
      }),
    ).rejects.toThrow('The record was changed by another program. Reload it.');
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('refuses unknown and read-only fields and records that do not exist', async () => {
    const cdx = cdxBytes([{ name: 'byname', expression: 'UPPER(NAME)' }]);
    const path = writeTable('P.DBF', people, { 'P.CDX': cdx });
    const version = sha1(recordBytes(readFileSync(path), 1));
    await expect(
      updateRecord(path, {
        recno: 1,
        version,
        values: { NAME: 'Zed' },
      }),
    ).rejects.toThrow('NAME cannot be edited: Used by index BYNAME');
    await expect(
      updateRecord(path, { recno: 1, version, values: { NOPE: '1' } }),
    ).rejects.toThrow('Unknown field: NOPE');
    await expect(
      updateRecord(path, {
        recno: 9,
        version,
        values: { AMOUNT: '1' },
      }),
    ).rejects.toThrow('Record 9 does not exist');
    expect(
      (await updateRecord(path, { recno: 1, version, values: { AMOUNT: '3' } }))
        .values.AMOUNT,
    ).toBe('3.00');
  });

  it('says so when the table file is read-only', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    chmodSync(path, 0o444);
    try {
      await expect(
        updateRecord(path, {
          recno: 1,
          version: sha1(recordBytes(before, 1)),
          values: { AMOUNT: '9' },
        }),
      ).rejects.toThrow('The table is read-only');
    } finally {
      chmodSync(path, 0o644);
    }
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('clears the NULL mark of a Visual FoxPro field it writes', async () => {
    const vfp: Fixture = {
      typeByte: 0x30,
      codePage: 0x03,
      fields: [
        { name: 'NAME', type: 'C', length: 5, flags: 0x02 },
        { name: '_NullFlags', type: '0', length: 1, flags: 0x05 },
      ],
      records: [[ascii('     '), Buffer.from([0x01])]],
    };
    const path = writeTable('V.DBF', vfp);
    const [row] = (await readRows(path, all)).rows;
    expect(row.values.NAME).toBeNull();
    expect(
      (
        await updateRecord(path, {
          recno: 1,
          version: row.version,
          values: { NAME: 'abc' },
        })
      ).values.NAME,
    ).toBe('abc');
  });
});

describe('backups', () => {
  it('copies the table and its side files once, before the first change', async () => {
    const memo = Buffer.alloc(512, 7);
    const path = writeTable('P.DBF', people, { 'P.FPT': memo });
    const before = readFileSync(path);
    await updateRecord(path, {
      recno: 1,
      version: sha1(recordBytes(before, 1)),
      values: { AMOUNT: '5' },
    });
    const folders = readdirSync(backups);
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatch(/^\d{8}-\d{6}-P\.DBF$/);
    const copy = join(backups, folders[0]);
    expect(readFileSync(join(copy, 'P.DBF')).equals(before)).toBe(true);
    expect(readFileSync(join(copy, 'P.FPT')).equals(memo)).toBe(true);
    const now = readFileSync(path);
    await updateRecord(path, {
      recno: 1,
      version: sha1(recordBytes(now, 1)),
      values: { AMOUNT: '6' },
    });
    expect(readdirSync(backups)).toHaveLength(1);
  });

  it('makes one backup for changes that arrive together, and refuses neither', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    await Promise.all([
      updateRecord(path, {
        recno: 1,
        version: sha1(recordBytes(before, 1)),
        values: { AMOUNT: '5' },
      }),
      updateRecord(path, {
        recno: 3,
        version: sha1(recordBytes(before, 3)),
        values: { AMOUNT: '7' },
      }),
    ]);
    const folders = readdirSync(backups);
    expect(folders).toHaveLength(1);
    expect(
      readFileSync(join(backups, folders[0], 'P.DBF')).equals(before),
    ).toBe(true);
  });

  it('gives same-named tables of two folders a backup each, even in the same second', async () => {
    const first = writeTable('P.DBF', people);
    const second = writeTable('P.DBF', people);
    const version = sha1(recordBytes(readFileSync(first), 1));
    await Promise.all(
      [first, second].map((path) =>
        updateRecord(path, { recno: 1, version, values: { AMOUNT: '9' } }),
      ),
    );
    expect(readdirSync(backups)).toHaveLength(2);
  });

  it('refuses to write when the backup cannot be made', async () => {
    const blocker = join(mkdtempSync(join(tmpdir(), 'dbf-blocked-')), 'file');
    writeFileSync(blocker, '');
    setDbfFiles({ resolve: () => null }, join(blocker, 'backups'));
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    await expect(
      updateRecord(path, {
        recno: 1,
        version: sha1(recordBytes(before, 1)),
        values: { AMOUNT: '5' },
      }),
    ).rejects.toThrow(
      'The backup copy could not be made, so nothing was changed',
    );
    expect(readFileSync(path).equals(before)).toBe(true);
  });
});

describe('appendRecord', () => {
  it('adds a record at the end, counts it and keeps the end-of-file mark', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    const row = await appendRecord(path, {
      values: { NAME: 'Dan', ACTIVE: 'true' },
    });
    const after = readFileSync(path);
    expect(row).toMatchObject({
      recno: 4,
      deleted: false,
      values: { NAME: 'Dan', AMOUNT: '', ACTIVE: 'true' },
    });
    expect(after.readUInt32LE(4)).toBe(4);
    expect(after.length).toBe(before.length + RECORD);
    expect(after[after.length - 1]).toBe(0x1a);
    expect(recordBytes(after, 4).toString('latin1')).toBe(
      ' Dan               T',
    );
    expect(
      after
        .subarray(HEADER, HEADER + 3 * RECORD)
        .equals(before.subarray(HEADER, HEADER + 3 * RECORD)),
    ).toBe(true);
  });

  it('refuses tables with an index or an auto-increment field', async () => {
    const indexed = writeTable('P.DBF', people, {
      'P.CDX': cdxBytes([{ name: 'x', expression: 'AMOUNT' }]),
    });
    await expect(appendRecord(indexed, { values: {} })).rejects.toThrow(
      'Records cannot be added to a table with an index: the index would miss them',
    );
    const auto: Fixture = {
      typeByte: 0x30,
      codePage: 0x03,
      fields: [{ name: 'ID', type: 'I', length: 4, flags: 0x0c }],
      records: [],
    };
    const path = writeTable('A.DBF', auto);
    await expect(appendRecord(path, { values: {} })).rejects.toThrow(
      'Records cannot be added to a table with an auto-increment field',
    );
    expect(readFileSync(path).readUInt32LE(4)).toBe(0);
  });
});

describe('setDeleted', () => {
  it('flips only the deleted mark (and the header date)', async () => {
    const path = writeTable('P.DBF', people);
    const before = readFileSync(path);
    const row = await setDeleted(path, {
      recno: 1,
      version: sha1(recordBytes(before, 1)),
      deleted: true,
    });
    const after = readFileSync(path);
    expect(row.deleted).toBe(true);
    expect(changed(before, after).filter((i) => i > 3)).toEqual([HEADER]);
    const restored = await setDeleted(path, {
      recno: 1,
      version: row.version,
      deleted: false,
    });
    expect(restored.deleted).toBe(false);
    expect(readFileSync(path).subarray(4).equals(before.subarray(4))).toBe(
      true,
    );
    await expect(
      setDeleted(path, { recno: 2, version: 'x', deleted: false }),
    ).rejects.toThrow('The record was changed by another program. Reload it.');
  });

  it('is allowed on an indexed table', async () => {
    const path = writeTable('P.DBF', people, {
      'P.CDX': cdxBytes([{ name: 'x', expression: 'NAME' }]),
    });
    const version = sha1(recordBytes(readFileSync(path), 1));
    expect(
      (await setDeleted(path, { recno: 1, version, deleted: true })).deleted,
    ).toBe(true);
    void basename(dirname(path));
  });
});

describe('review fixes', () => {
  it('refuses delete and restore when an index depends on the deleted mark', async () => {
    const path = writeTable('P.DBF', people, {
      'P.CDX': cdxBytes([{ name: 'del', expression: 'DELETED()' }]),
    });
    const version = sha1(recordBytes(readFileSync(path), 1));
    await expect(
      setDeleted(path, { recno: 1, version, deleted: true }),
    ).rejects.toThrow(
      'Records cannot be deleted or restored here: an index depends on the deleted mark',
    );
  });

  it('keeps leading spaces of character fields, which right-justified keys rely on', async () => {
    const coded: Fixture = {
      fields: [{ name: 'CODE', type: 'C', length: 6 }],
      records: [[ascii('    15')]],
    };
    const path = writeTable('K.DBF', coded);
    const [row] = (await readRows(path, all)).rows;
    expect(row.values.CODE).toBe('    15');
    await updateRecord(path, {
      recno: 1,
      version: row.version,
      values: { CODE: '    16' },
    });
    const file = readFileSync(path);
    const at = file.readUInt16LE(8);
    expect(file.subarray(at, at + 7).toString('latin1')).toBe('     16');
  });

  it('refuses to append while another program is part-way through its own append', async () => {
    const path = writeTable('P.DBF', people);
    appendFileSync(path, Buffer.from([0x1a, 0, 0]));
    await expect(appendRecord(path, { values: { NAME: 'x' } })).rejects.toThrow(
      'Another program is adding records to this table. Try again in a moment.',
    );
  });

  it('starts appended varbinary fields empty', async () => {
    const vfp: Fixture = {
      typeByte: 0x30,
      codePage: 0x03,
      fields: [
        { name: 'BIN', type: 'Q', length: 4 },
        { name: 'NAME', type: 'C', length: 4 },
      ],
      records: [],
    };
    const path = writeTable('Q.DBF', vfp);
    expect(
      (await appendRecord(path, { values: { NAME: 'a' } })).values.BIN,
    ).toBe('0x00000000');
  });

  it('backs up again in each new opening, never colliding with an earlier copy', async () => {
    const path = writeTable('P.DBF', people);
    const write = async (amount: string) =>
      updateRecord(path, {
        recno: 1,
        version: sha1(recordBytes(readFileSync(path), 1)),
        values: { AMOUNT: amount },
      });
    await write('5');
    startEditing(path);
    await write('6');
    startEditing(path);
    await write('7');
    expect(readdirSync(backups)).toHaveLength(3);
  });
});
