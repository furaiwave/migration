import { iterateRecords, previewValue, type PreviewValue } from '../addon';
import { createDecoder, type TextDecoderLike } from '../codepages';
import { openReader } from '../file-bytes';
import {
  isMemoField,
  openMemo,
  VFP_TYPE_BYTES,
  type MemoReader,
} from '../memo';
import type { DbfFieldDescriptor } from '../types/dbf-field.types';
import type { DbfParseResult } from '../types/dbf-result.types';
import type { DbfSource } from '../types/dbf-session.types';

/**
 * Server-side table browsing: the client asks for one window of rows at a time, and search,
 * sorting and the first-letter filter run over the whole table here, not over the rows a browser
 * happens to hold. Results of a scan are cached per table, so scrolling through them is cheap.
 */

export interface BrowseQuery {
  readonly offset: number;
  readonly limit: number;
  /** Text to look for; '' shows every row. */
  readonly search: string;
  /** Column to search in; null searches every text, number and date column. */
  readonly column: string | null;
  readonly sort: string | null;
  readonly desc: boolean;
  /** A bucket from `letters` (see letterOf); null shows all. */
  readonly letter: string | null;
  /** Column the letter buckets are counted on; null skips them. */
  readonly letterColumn: string | null;
  /** BCP 47 tag of the client language: alphabet order and letter case follow it. */
  readonly locale: string;
}

export interface BrowseRow {
  /** One-based RECNO(), the same number FoxPro shows; deleted records keep their numbers. */
  readonly recno: number;
  readonly values: Readonly<Record<string, PreviewValue>>;
}

export interface LetterCount {
  readonly letter: string;
  readonly count: number;
}

export interface BrowseResult {
  /** Rows matching search and letter. */
  readonly total: number;
  /** Live rows in the table. */
  readonly tableTotal: number;
  readonly offset: number;
  readonly rows: readonly BrowseRow[];
  /** First-letter buckets of `letterColumn` among the rows the search matches. */
  readonly letters: readonly LetterCount[] | null;
  readonly elapsedMs: number;
}

export const MAX_BROWSE_LIMIT = 500;
export const MAX_SEARCH_LENGTH = 200;
/** Bucket for values that start with a digit. */
export const DIGITS_BUCKET = '0-9';
/** Bucket for values with neither letters nor digits. */
export const OTHER_BUCKET = '#';

export class BrowseCancelledError extends Error {
  constructor() {
    super('The request was cancelled');
  }
}

// ---------------------------------------------------------------- values

type Kind = 'text' | 'number' | 'date' | 'boolean' | 'memo' | 'binary';

const NUMBER_TYPES = new Set(['N', 'F', 'Y', 'I', '+', 'O']);
const BINARY_TYPES = new Set(['G', 'P', 'Q', '0']);

export function fieldKind(field: DbfFieldDescriptor, typeByte: number): Kind {
  const vfp = VFP_TYPE_BYTES.has(typeByte);
  if (isMemoField(field.type, vfp))
    return field.type === 'M' ? 'memo' : 'binary';
  if (BINARY_TYPES.has(field.type)) return 'binary';
  if (NUMBER_TYPES.has(field.type) || field.type === 'B') return 'number';
  if (field.type === 'D' || field.type === 'T' || field.type === '@')
    return 'date';
  if (field.type === 'L') return 'boolean';
  return 'text';
}

const isMarker = (value: string): boolean => value.startsWith('(memo:');

/** The value as the client shows it, which is what a search has to match. */
function shownText(kind: Kind, value: PreviewValue): string | null {
  if (value === null || value === '' || isMarker(value)) return null;
  if (kind === 'date' && /^\d{8}$/.test(value))
    return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  return value;
}

/** Case-insensitive, and Cyrillic yo (U+0451) matches ye (U+0435): people rarely type the dots. */
export function fold(text: string): string {
  const lower = text.toLowerCase();
  // Most values have neither letter; skip the regex work for them.
  return lower.includes('\u0451') || lower.includes('ς')
    ? lower.replace(/\u0451/g, '\u0435').replace(/ς/g, 'σ')
    : lower;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const DIGIT = /\p{N}/u;

/** First-letter bucket of a value: its first letter in upper case, '0-9', or '#'. */
export function letterOf(value: string, locale: string): string {
  const first = LETTER_OR_DIGIT.exec(value)?.[0];
  if (!first) return OTHER_BUCKET;
  if (DIGIT.test(first)) return DIGITS_BUCKET;
  return first.toLocaleUpperCase(locale);
}

const collators = new Map<string, Intl.Collator>();

/** Alphabetical order of the client's language; digits inside text compare as numbers (A2 < A10). */
export function collatorFor(locale: string): Intl.Collator {
  let collator = collators.get(locale);
  if (!collator) {
    try {
      collator = new Intl.Collator(locale, {
        numeric: true,
        sensitivity: 'base',
      });
    } catch {
      collator = new Intl.Collator('en', {
        numeric: true,
        sensitivity: 'base',
      });
    }
    collators.set(locale, collator);
  }
  return collator;
}

const exactCollators = new Map<string, Intl.Collator>();

function exactCollatorFor(locale: string): Intl.Collator {
  let collator = exactCollators.get(locale);
  if (!collator) {
    try {
      collator = new Intl.Collator(locale);
    } catch {
      collator = new Intl.Collator('en');
    }
    exactCollators.set(locale, collator);
  }
  return collator;
}

// ---------------------------------------------------------------- table state

/** Record positions (zero-based, deleted ones included) in display order. null: every record, in file order. */
type Order = Uint32Array | null;

/** One scan's result; both sort directions are derived from the same ranks, in O(n). */
interface Computed {
  /** Matching record positions in file order. */
  readonly positions: Uint32Array;
  /** Sort rank per position (0 = empty value); null when not sorted. */
  readonly ranks: Uint32Array | null;
  readonly maxRank: number;
  readonly letters: readonly LetterCount[] | null;
  readonly orders: { asc?: Uint32Array; desc?: Uint32Array };
}

function orderOf(done: Computed, desc: boolean): Uint32Array {
  if (!done.ranks) return done.positions;
  const dir = desc ? 'desc' : 'asc';
  return (done.orders[dir] ??= orderByRank(
    done.positions,
    done.ranks,
    done.maxRank,
    desc,
  ));
}

interface Shared<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
  done: boolean;
}

interface TableState {
  readonly header: DbfParseResult['header'];
  readonly fields: readonly DbfFieldDescriptor[];
  readonly kinds: readonly Kind[];
  readonly decoder: TextDecoderLike;
  readonly memo: MemoReader | null;
  readonly source: DbfSource;
  readonly liveCount: number;
  live: Shared<Order> | null;
  readonly queries: Map<string, Shared<Computed>>;
}

/** Results are tied to one parse: a different encoding produces a new result and a fresh cache. */
const states = new WeakMap<DbfParseResult, TableState>();
const CACHED_QUERIES = 6;

function stateOf(result: DbfParseResult, source: DbfSource): TableState {
  let state = states.get(result);
  if (!state) {
    const header = result.header;
    state = {
      header,
      fields: header.fields,
      kinds: header.fields.map((f) => fieldKind(f, header.typeByte)),
      decoder: createDecoder(result.encoding),
      memo: source.memo
        ? openMemo(source.memo.buffer, source.memo.format)
        : null,
      source,
      liveCount: result.totalRecords,
      live: null,
      queries: new Map(),
    };
    states.set(result, state);
  }
  return state;
}

const cancelled = () => new BrowseCancelledError();

/** Yields to the event loop every ~20 ms so other requests are served during a long scan. */
class Pacer {
  private last = Date.now();
  private count = 0;
  constructor(private readonly signal: AbortSignal) {}
  /** Cheap enough to call for every record. */
  async step(): Promise<void> {
    if (++this.count & 1023) return;
    await this.check();
  }
  async check(): Promise<void> {
    if (Date.now() - this.last < 20) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.last = Date.now();
    if (this.signal.aborted) throw cancelled();
  }
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(cancelled());
    const abort = () => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Runs `compute` once for everyone who asks for the same thing. When every request that waits for
 * an unfinished scan goes away (the user typed on), the scan stops.
 */
async function share<T>(
  get: () => Shared<T> | null,
  set: (entry: Shared<T> | null) => void,
  compute: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let entry = get();
  if (!entry) {
    const controller = new AbortController();
    const created: Shared<T> = {
      controller,
      waiters: 0,
      done: false,
      promise: compute(controller.signal),
    };
    created.promise.then(
      () => {
        created.done = true;
      },
      () => {
        if (get() === created) set(null);
      },
    );
    set(created);
    entry = created;
  }
  const current = entry;
  current.waiters++;
  const leave = () => {
    current.waiters--;
    if (!current.done && current.waiters === 0) {
      current.controller.abort();
      if (get() === current) set(null);
    }
  };
  signal.addEventListener('abort', leave, { once: true });
  try {
    return await untilAborted(current.promise, signal);
  } finally {
    signal.removeEventListener('abort', leave);
    if (!signal.aborted) current.waiters--;
  }
}

function layoutOf(state: TableState) {
  const { firstRecordOffset, recordLength, recordCount } = state.header;
  return { firstRecordOffset, recordLength, recordCount };
}

/** Positions of the live records; null when nothing is deleted and positions are 0..n-1. */
function liveOrder(state: TableState, signal: AbortSignal): Promise<Order> {
  if (state.liveCount === state.header.recordCount)
    return Promise.resolve(null);
  return share(
    () => state.live,
    (entry) => {
      state.live = entry;
    },
    async (own) => {
      const order = new Uint32Array(state.liveCount);
      const pacer = new Pacer(own);
      let n = 0;
      for (const { recno } of iterateRecords(
        state.source.dbf,
        layoutOf(state),
        'live',
      )) {
        if (n < order.length) order[n] = recno - 1;
        n++;
        await pacer.step();
      }
      return n === order.length
        ? order
        : order.slice(0, Math.min(n, order.length));
    },
    signal,
  );
}

// ---------------------------------------------------------------- scanning

interface Plan {
  readonly search: string;
  /** Field indexes the search looks at. */
  readonly searchIn: readonly number[];
  readonly sortAt: number;
  readonly letterAt: number;
  readonly letter: string | null;
  readonly desc: boolean;
  readonly locale: string;
}

function columnIndex(state: TableState, name: string | null): number {
  if (name === null) return -1;
  const index = state.fields.findIndex((f) => !f.system && f.name === name);
  if (index < 0) throw new RangeError(`Unknown column: ${name}`);
  return index;
}

function planOf(state: TableState, query: BrowseQuery): Plan {
  const search = fold(query.search.trim());
  const column = columnIndex(state, query.column);
  const searchIn =
    column >= 0
      ? [column]
      : state.fields.flatMap((f, i) =>
          !f.system && ['text', 'number', 'date'].includes(state.kinds[i])
            ? [i]
            : [],
        );
  const letterAt = columnIndex(state, query.letterColumn);
  return {
    search,
    searchIn,
    sortAt: columnIndex(state, query.sort),
    letterAt,
    letter: letterAt >= 0 ? query.letter : null,
    desc: query.desc,
    locale: query.locale,
  };
}

const keyOf = (plan: Plan): string =>
  JSON.stringify([
    plan.search,
    plan.searchIn,
    plan.sortAt,
    plan.letterAt,
    plan.letter,
    plan.locale,
  ]);

/** Positions ordered by integer rank, stable, in O(n); rank 0 (empty) stays last in either direction. */
function orderByRank(
  positions: Uint32Array,
  ranks: Uint32Array,
  maxRank: number,
  desc: boolean,
): Uint32Array {
  const starts = new Uint32Array(maxRank + 1);
  for (let i = 0; i < ranks.length; i++) starts[ranks[i]]++;
  // Slots: ranks 1..max ascending (or max..1), then the empty values.
  let at = 0;
  for (let k = 0; k < maxRank; k++) {
    const r = desc ? maxRank - k : k + 1;
    const count = starts[r];
    starts[r] = at;
    at += count;
  }
  starts[0] = at;
  const sorted = new Uint32Array(positions.length);
  for (let i = 0; i < ranks.length; i++)
    sorted[starts[ranks[i]]++] = positions[i];
  return sorted;
}

/** Ranks 1..k of numbers (NaN = empty = 0), equal values sharing one rank. */
function numberRanks(values: Float64Array): {
  ranks: Uint32Array;
  max: number;
} {
  let m = 0;
  const present = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++)
    if (!Number.isNaN(values[i])) present[m++] = values[i];
  const sorted = present.subarray(0, m).sort();
  let k = 0;
  for (let i = 0; i < m; i++)
    if (k === 0 || sorted[i] !== sorted[k - 1]) sorted[k++] = sorted[i];
  const ranks = new Uint32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const x = values[i];
    if (Number.isNaN(x)) continue;
    let lo = 0,
      hi = k - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    ranks[i] = lo + 1;
  }
  return { ranks, max: k };
}

/**
 * Merge sort that yields to the event loop: collation of a few hundred thousand distinct names
 * takes about a second, and other requests should not wait for it.
 */
async function sortAsync(
  items: Uint32Array,
  compare: (a: number, b: number) => number,
  pacer: Pacer,
): Promise<Uint32Array> {
  const n = items.length;
  const RUN = 2048;
  for (let lo = 0; lo < n; lo += RUN) {
    items.subarray(lo, Math.min(n, lo + RUN)).sort(compare);
    await pacer.check();
  }
  let src: Uint32Array = items,
    dst: Uint32Array = new Uint32Array(n);
  for (let width = RUN; width < n; width *= 2) {
    for (let lo = 0; lo < n; lo += 2 * width) {
      const mid = Math.min(n, lo + width),
        hi = Math.min(n, lo + 2 * width);
      let i = lo,
        j = mid,
        o = lo;
      while (i < mid && j < hi) {
        dst[o++] = compare(src[j], src[i]) < 0 ? src[j++] : src[i++];
        if (!(o & 16383)) await pacer.check();
      }
      while (i < mid) dst[o++] = src[i++];
      while (j < hi) dst[o++] = src[j++];
    }
    [src, dst] = [dst, src];
  }
  return src;
}

/** True when every byte decodes to exactly one character, so text offsets equal byte offsets. */
function isSingleByte(decoder: TextDecoderLike): boolean {
  try {
    return (
      decoder.decode(Uint8Array.from([0x81, 0x40])).length === 2 &&
      decoder.decode(Uint8Array.from([0xe4, 0xbd, 0xa0])).length === 3 &&
      decoder.decode(Uint8Array.from([0xc3, 0xa9])).length === 2
    );
  } catch {
    return false;
  }
}

/** Shown text is (a trimmed part of) the raw bytes, so a whole-record decode contains it. */
const RAW_TEXT_TYPES = new Set(['C', 'V', 'N', 'F']);

async function scan(
  state: TableState,
  plan: Plan,
  signal: AbortSignal,
): Promise<Computed> {
  const { fields, kinds, decoder, memo } = state;
  const typeByte = state.header.typeByte;
  const pacer = new Pacer(signal);
  // Each field is decoded at most once per record: stamp says which record values[i] belongs to.
  const values: PreviewValue[] = new Array<PreviewValue>(fields.length).fill(
    null,
  );
  const stamp = new Int32Array(fields.length).fill(-1);
  let current = 0;
  const value = (record: Buffer, i: number): PreviewValue => {
    if (stamp[i] !== current) {
      values[i] = previewValue(fields[i], record, typeByte, decoder, memo);
      stamp[i] = current;
    }
    return values[i];
  };

  // Searching many columns: decode the record once and look for the text in all of it. Only
  // records that contain it somewhere are checked field by field (a hit could span two fields).
  const prefilter =
    plan.search !== '' && plan.searchIn.length > 2 && isSingleByte(decoder);
  const dateExtras = plan.searchIn.filter((i) => fields[i].type === 'D');
  const computedExtras = plan.searchIn.filter(
    (i) => !RAW_TEXT_TYPES.has(fields[i].type) && fields[i].type !== 'D',
  );

  let positions = new Uint32Array(
    Math.max(16, Math.min(state.liveCount, 1 << 16)),
  );
  let n = 0;
  const sortKind = plan.sortAt >= 0 ? kinds[plan.sortAt] : null;
  let numbers: Float64Array | null =
    sortKind === 'number' ? new Float64Array(positions.length) : null;
  let uniqueOf: Uint32Array | null =
    sortKind && sortKind !== 'number'
      ? new Uint32Array(positions.length)
      : null;
  const uniques = new Map<string, number>();
  const counts = plan.letterAt >= 0 ? new Map<string, number>() : null;
  const bucketOfChar = new Map<string, string | null>();
  const bucketOf = (text: string): string => {
    // Usually the first character decides; remember what each character means.
    for (const ch of text) {
      let bucket = bucketOfChar.get(ch);
      if (bucket === undefined) {
        bucket = LETTER_OR_DIGIT.test(ch) ? letterOf(ch, plan.locale) : null;
        bucketOfChar.set(ch, bucket);
      }
      if (bucket !== null) return bucket;
    }
    return OTHER_BUCKET;
  };

  const grow = () => {
    const size = positions.length * 2;
    const p = new Uint32Array(size);
    p.set(positions);
    positions = p;
    if (numbers) {
      const x = new Float64Array(size);
      x.set(numbers);
      numbers = x;
    }
    if (uniqueOf) {
      const x = new Uint32Array(size);
      x.set(uniqueOf);
      uniqueOf = x;
    }
  };

  for (const { record, recno } of iterateRecords(
    state.source.dbf,
    layoutOf(state),
    'live',
  )) {
    await pacer.step();
    current = recno;
    if (plan.search) {
      if (prefilter) {
        let text = decoder.decode(record);
        for (const i of dateExtras) {
          const raw = text.substr(fields[i].offset, 8);
          if (/^\d{8}$/.test(raw))
            text += ` ${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
        }
        for (const i of computedExtras) text += ' ' + (value(record, i) ?? '');
        if (!fold(text).includes(plan.search)) continue;
      }
      let hit = false;
      for (const i of plan.searchIn) {
        const text = shownText(kinds[i], value(record, i));
        if (text !== null && fold(text).includes(plan.search)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
    }
    if (counts) {
      const text = shownText(
        kinds[plan.letterAt],
        value(record, plan.letterAt),
      );
      if (text === null) {
        if (plan.letter) continue;
      } else {
        const bucket = bucketOf(text);
        counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
        if (plan.letter && bucket !== plan.letter) continue;
      }
    }
    if (n === positions.length) grow();
    positions[n] = recno - 1;
    if (sortKind) {
      const v = value(record, plan.sortAt);
      if (numbers) {
        const x = v === null || v === '' ? NaN : Number(v);
        numbers[n] = Number.isFinite(x) ? x : NaN;
      } else if (uniqueOf) {
        if (v === null || v === '') uniqueOf[n] = 0;
        else {
          let id = uniques.get(v);
          if (id === undefined) uniques.set(v, (id = uniques.size + 1));
          uniqueOf[n] = id;
        }
      }
    }
    n++;
  }

  const matched: Uint32Array = positions.slice(0, n);
  let ranks: Uint32Array | null = null;
  let maxRank = 0;
  if (numbers) {
    ({ ranks, max: maxRank } = numberRanks(numbers.subarray(0, n)));
  } else if (uniqueOf) {
    // Sort the distinct values once (usually far fewer than rows); rows then go by integer rank.
    const collator = collatorFor(plan.locale);
    const distinct = [...uniques.keys()];
    uniques.clear();
    const ids = new Uint32Array(distinct.length);
    for (let i = 0; i < ids.length; i++) ids[i] = i;
    const byText = await sortAsync(
      ids,
      (a, b) => collator.compare(distinct[a], distinct[b]),
      pacer,
    );
    const rankOfId = new Uint32Array(distinct.length + 1);
    let rank = 0;
    for (let i = 0; i < byText.length; i++) {
      if (
        i === 0 ||
        collator.compare(distinct[byText[i - 1]], distinct[byText[i]]) !== 0
      )
        rank++;
      rankOfId[byText[i] + 1] = rank;
      if (!(i & 16383)) await pacer.check();
    }
    ranks = new Uint32Array(n);
    for (let i = 0; i < n; i++) ranks[i] = rankOfId[uniqueOf[i]];
    maxRank = rank;
  }

  let letters: LetterCount[] | null = null;
  if (counts) {
    const collator = collatorFor(plan.locale);
    // Cyrillic Ye and Yo are one letter for sorting words, but separate buttons: unaccented first.
    const exact = exactCollatorFor(plan.locale);
    const weight = (l: string) =>
      l === DIGITS_BUCKET ? 0 : l === OTHER_BUCKET ? 2 : 1;
    letters = [...counts.entries()]
      .map(([letter, count]) => ({ letter, count }))
      .sort(
        (a, b) =>
          weight(a.letter) - weight(b.letter) ||
          collator.compare(a.letter, b.letter) ||
          exact.compare(a.letter, b.letter),
      );
  }
  return { positions: matched, ranks, maxRank, letters, orders: {} };
}

function computed(
  state: TableState,
  plan: Plan,
  signal: AbortSignal,
): Promise<Computed> {
  const key = keyOf(plan);
  const touch = state.queries.get(key);
  if (touch) {
    state.queries.delete(key);
    state.queries.set(key, touch);
  }
  return share(
    () => state.queries.get(key) ?? null,
    (entry) => {
      if (!entry) {
        state.queries.delete(key);
        return;
      }
      state.queries.set(key, entry);
      // Forget the oldest finished results; scans someone still waits for are kept.
      for (const [k, e] of state.queries) {
        if (state.queries.size <= CACHED_QUERIES) break;
        if (e.done) state.queries.delete(k);
      }
    },
    (own) => scan(state, plan, own),
    signal,
  );
}

// ---------------------------------------------------------------- page

function readRows(
  state: TableState,
  positions: ArrayLike<number>,
): BrowseRow[] {
  const { fields, decoder, memo } = state;
  const { firstRecordOffset, recordLength, typeByte } = state.header;
  const reader = openReader(state.source.dbf);
  try {
    const rows: BrowseRow[] = [];
    for (let i = 0; i < positions.length; i++) {
      const position = positions[i];
      const record = reader.read(
        firstRecordOffset + position * recordLength,
        recordLength,
      );
      const values: Record<string, PreviewValue> = {};
      for (const field of fields)
        values[field.name] = field.system
          ? ''
          : previewValue(field, record, typeByte, decoder, memo);
      rows.push({ recno: position + 1, values });
    }
    return rows;
  } finally {
    reader.close();
  }
}

export async function browseTable(
  result: DbfParseResult,
  source: DbfSource,
  query: BrowseQuery,
  signal: AbortSignal,
): Promise<BrowseResult> {
  const started = Date.now();
  const state = stateOf(result, source);
  const plan = planOf(state, query);
  const limit = Math.max(0, Math.min(MAX_BROWSE_LIMIT, query.limit));
  const offset = Math.max(0, query.offset);

  let total: number;
  let positions: ArrayLike<number>;
  let letters: readonly LetterCount[] | null = null;
  if (!plan.search && plan.sortAt < 0 && plan.letterAt < 0) {
    const order = await liveOrder(state, signal);
    total = state.liveCount;
    const end = Math.min(total, offset + limit);
    positions = order
      ? order.subarray(Math.min(offset, end), end)
      : Array.from({ length: Math.max(0, end - offset) }, (_, i) => offset + i);
  } else {
    const done = await computed(state, plan, signal);
    const order = orderOf(done, plan.desc);
    total = order.length;
    letters = done.letters;
    positions = order.subarray(
      Math.min(offset, total),
      Math.min(total, offset + limit),
    );
  }
  if (signal.aborted) throw cancelled();
  return {
    total,
    tableTotal: state.liveCount,
    offset,
    rows: readRows(state, positions),
    letters,
    elapsedMs: Date.now() - started,
  };
}
