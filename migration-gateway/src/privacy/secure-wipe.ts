import * as fs from 'node:fs';
import { open, lstat, readdir, rmdir, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SESSION_ROOT } from './temp-root';
import type { NativeConnectorService } from '../dbf/native-connector.service';

/**
 * Removal of the app's temporary data (uploaded tables, staged uploads, data-tool exports).
 * Every file is overwritten with zeros, flushed and truncated before it is deleted. The Rust
 * connector does it when it is built; otherwise the same steps run here.
 *
 * On SSDs and copy-on-write volumes the drive may still hold old blocks elsewhere; full-disk
 * encryption is what makes deleted data unreadable there. Overwriting is the best a program can do.
 */

/** Must match MARKER in native/db-connector/src/wipe.rs. */
export const WIPE_MARKER = '.data-migrator-temp';
const BLOCK = 1 << 20;

export interface WipeSummary {
  /** Which engine overwrote the files. */
  readonly engine: 'rust' | 'node';
  readonly files: number;
  readonly bytes: number;
  /** Entries that could not be removed (still open, no permission). */
  readonly failed: number;
}

type Wiper = Pick<NativeConnectorService, 'wipe' | 'available'>;

const EMPTY: WipeSummary = { engine: 'node', files: 0, bytes: 0, failed: 0 };

/** Creates the temporary root and its marker; the Rust connector refuses folders without it. */
export function ensureTempRoot(): string {
  fs.mkdirSync(SESSION_ROOT, { recursive: true, mode: 0o700 });
  const marker = path.join(SESSION_ROOT, WIPE_MARKER);
  if (!fs.existsSync(marker))
    fs.writeFileSync(
      marker,
      'Temporary data of Data Migrator. Everything here is wiped on exit.\n',
      { mode: 0o600 },
    );
  return SESSION_ROOT;
}

function inside(target: string): boolean {
  const root = path.resolve(SESSION_ROOT);
  const full = path.resolve(target);
  return (
    full.startsWith(root + path.sep) && path.basename(full) !== WIPE_MARKER
  );
}

/** Zeros over the whole length, flushed, then the size dropped to 0. */
async function overwrite(file: string, length: number): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, 'r+');
    const zeros = Buffer.alloc(Math.min(BLOCK, Math.max(1, length)));
    for (let done = 0; done < length; ) {
      const { bytesWritten } = await handle.write(
        zeros,
        0,
        Math.min(zeros.length, length - done),
        done,
      );
      done += bytesWritten;
    }
    await handle.sync();
    await handle.truncate(0);
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The same steps as the Rust connector: links are removed, never followed. */
export async function wipeInNode(target: string): Promise<WipeSummary> {
  let files = 0,
    bytes = 0,
    failed = 0;
  const visit = async (entry: string): Promise<void> => {
    let stat: fs.Stats;
    try {
      stat = await lstat(entry);
    } catch {
      return; // Already gone.
    }
    if (stat.isSymbolicLink()) {
      await unlink(entry).catch(() => failed++);
      return;
    }
    if (stat.isDirectory()) {
      let children: string[] = [];
      try {
        children = await readdir(entry);
      } catch {
        failed++;
      }
      for (const child of children) await visit(path.join(entry, child));
      await rmdir(entry).catch(() => failed++);
      return;
    }
    const overwritten = await overwrite(entry, stat.size);
    try {
      await unlink(entry);
      if (overwritten) {
        files++;
        bytes += stat.size;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed++;
    }
  };
  await visit(target);
  return { engine: 'node', files, bytes, failed };
}

/** One staged file (a failed upload): overwritten and deleted here, without a connector run. */
export async function wipeFile(file: string): Promise<void> {
  if (inside(file)) await wipeInNode(file);
}

const add = (a: WipeSummary, b: WipeSummary): WipeSummary => ({
  engine: a.files || a.failed ? a.engine : b.engine,
  files: a.files + b.files,
  bytes: a.bytes + b.bytes,
  failed: a.failed + b.failed,
});

/** Overwrites and deletes `targets` (paths inside the temporary root; others are ignored). */
export async function wipePaths(
  targets: readonly string[],
  native?: Partial<Wiper>,
): Promise<WipeSummary> {
  const valid = [...new Set(targets.map((t) => path.resolve(t)))].filter(
    (t) => inside(t) && fs.existsSync(t),
  );
  if (valid.length === 0) return EMPTY;
  const root = ensureTempRoot();
  let summary = EMPTY;
  let left = valid;
  if (native?.available && typeof native.wipe === 'function') {
    try {
      const report = await native.wipe(root, valid);
      summary = {
        engine: 'rust',
        files: report.files,
        bytes: report.bytes,
        failed: 0,
      };
      // Whatever the connector could not remove (in use, busy) is tried once more here.
      left = valid.filter((t) => fs.existsSync(t));
    } catch {
      /* Fall back to the same steps in Node. */
    }
  }
  for (const target of left) summary = add(summary, await wipeInNode(target));
  return summary;
}

/**
 * Moves a folder out of the way (atomically, so nothing reads it any more) and returns where it
 * went; the caller wipes that path in the background.
 */
export function detach(target: string): string {
  if (!inside(target) || !fs.existsSync(target)) return target;
  const trash = path.join(SESSION_ROOT, `.trash-${randomUUID()}`);
  try {
    fs.renameSync(target, trash);
    return trash;
  } catch {
    return target;
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Only names this app creates are ever wiped, even if the folder is shared with other files. */
const OWNED_TOP = new RegExp(`^(?:${UUID}|[.]trash-${UUID})$`);
const OWNED_UPLOAD = new RegExp(`^${UUID}[.](?:upload|scan)$`);
const OWNED_JOB = /^job-[A-Za-z0-9]+$/;

/**
 * The app's own entries in the temporary root: session folders, detached folders, staged uploads
 * and (with `tools`) data-tool job folders. The service folders themselves and the marker stay.
 */
export function ownedEntries({ tools = true } = {}): string[] {
  const list = (dir: string, owned: RegExp) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => owned.test(name))
        .map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  return [
    ...list(SESSION_ROOT, OWNED_TOP),
    ...list(path.join(SESSION_ROOT, '.uploads'), OWNED_UPLOAD),
    ...(tools ? list(path.join(SESSION_ROOT, '.tools'), OWNED_JOB) : []),
  ];
}
