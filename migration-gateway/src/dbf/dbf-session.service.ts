import {
  Injectable,
  NotFoundException,
  Logger,
  BadRequestException,
  ConflictException,
  HttpException,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseTable } from './dbf-parse';
import { SESSION_ROOT, UPLOAD_ROOT, sweepAbandonedUploads } from './dbf-upload';
import { diskBytes, type ByteSource, type DiskBytes } from '../file-bytes';
import type { MemoFormat } from '../memo';
import type {
  DbfSession,
  DbfSource,
  ParsedFileMap,
  SourceFileMap,
} from '../types/dbf-session.types';
import type {
  SessionId,
  ManualRelationship,
  AddManualRelationShipDto,
  DbfRelationship,
  FileName,
} from '../types/dbf-relationship.types';
import {
  relationshipId,
  toFileName,
  toSessionId,
} from '../types/dbf-relationship.types';

// Sessions live on disk so a backend restart (nest start --watch restarts on every save) loses nothing.
// Memory only holds the ones in use; the disk copy is the source of truth until it expires.
const MEMORY_IDLE_MS = 30 * 60 * 1000;
const DISK_IDLE_MS = 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;
const META_FILE = 'session.json';
// Ids end up in file paths; anything but a UUID is refused before touching the disk.
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface StoredFile {
  readonly fileName: string;
  readonly dbf: string;
  readonly memo: {
    readonly fileName: string;
    readonly format: MemoFormat;
    readonly path: string;
  } | null;
  /** Absent in sessions stored before index files were accepted. */
  readonly index?: { readonly fileName: string; readonly path: string } | null;
}

/** session.json: everything needed to rebuild a session from the files next to it. */
interface StoredSession {
  readonly version: 1;
  readonly id: string;
  readonly createdAt: string;
  readonly previewRows: number;
  readonly files: readonly StoredFile[];
  readonly manualRels: readonly DbfRelationship[];
  readonly disabledRels: readonly string[];
  readonly encodings: Readonly<Record<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function every<T>(
  value: unknown,
  guard: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every((item: unknown) => guard(item));
}
function isString(value: unknown): value is string {
  return typeof value === 'string';
}
function isStoredFile(value: unknown): value is StoredFile {
  if (!isRecord(value) || !isString(value.fileName) || !isString(value.dbf))
    return false;
  if (
    value.memo !== null &&
    (!isRecord(value.memo) ||
      !isString(value.memo.fileName) ||
      !isString(value.memo.path) ||
      !['fpt', 'dbt'].includes(String(value.memo.format)))
  )
    return false;
  return (
    value.index == null ||
    (isRecord(value.index) &&
      isString(value.index.fileName) &&
      isString(value.index.path))
  );
}
function isStoredRelationship(value: unknown): value is DbfRelationship {
  if (
    !isRecord(value) ||
    !['sourceFile', 'sourceField', 'targetFile', 'targetField'].every((key) =>
      isString(value[key]),
    )
  )
    return false;
  if (value.kind === 'manual')
    return value.label === undefined || isString(value.label);
  if (!['certain', 'high', 'medium', 'low'].includes(String(value.confidence)))
    return false;
  return (
    (value.kind === 'auto_fk' && isString(value.inferredFrom)) ||
    (value.kind === 'auto_name' &&
      ['exact_name', 'normalized_name'].includes(String(value.matchedOn)))
  );
}
function isStoredSession(value: unknown): value is StoredSession {
  return (
    isRecord(value) &&
    value.version === 1 &&
    isString(value.id) &&
    isString(value.createdAt) &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.previewRows === 'number' &&
    Number.isInteger(value.previewRows) &&
    value.previewRows >= 0 &&
    value.previewRows <= 100000 &&
    every(value.files, isStoredFile) &&
    value.files.length > 0 &&
    new Set(value.files.map((file) => file.fileName)).size ===
      value.files.length &&
    every(value.manualRels, isStoredRelationship) &&
    every(value.disabledRels, isString) &&
    isRecord(value.encodings) &&
    Object.values(value.encodings).every(isString)
  );
}

const sessionDir = (id: string): string => path.join(SESSION_ROOT, id);

@Injectable()
export class DbfSessionService implements OnModuleInit {
  private readonly logger = new Logger(DbfSessionService.name);

  private readonly store = new Map<SessionId, DbfSession>();
  private readonly lastUsed = new Map<SessionId, number>();
  private readonly active = new Map<SessionId, number>();
  /** Layout of each session's files on disk, written once at upload. */
  private readonly layouts = new Map<SessionId, readonly StoredFile[]>();

  onModuleInit(): void {
    this.sweepDisk();
    sweepAbandonedUploads(Date.now() - DISK_IDLE_MS);
  }

  createSession(
    files: ParsedFileMap,
    sources: SourceFileMap,
    previewRows: number,
  ): DbfSession {
    this.evictIdle();
    const id: SessionId = toSessionId(randomUUID());
    const session: DbfSession = {
      id,
      retain: () => this.retainSession(id),
      createdAt: new Date(),
      files,
      sources: this.writeFiles(id, sources),
      manualRels: [],
      disabledRels: new Set(),
      encodings: new Map(),
      previewRows,
    };
    try {
      this.writeMeta(session);
    } catch (error) {
      this.deleteSession(id);
      throw error;
    }
    this.store.set(id, session);
    this.lastUsed.set(id, Date.now());
    this.logger.log(`Session created: ${id} | files: ${files.size}`);
    return session;
  }

  getSession(id: SessionId): DbfSession {
    const session = this.store.get(id) ?? this.restore(id);
    const now = Date.now();
    const previous = this.lastUsed.get(id) ?? 0;
    this.lastUsed.set(id, now);
    if (now - previous > TOUCH_EVERY_MS) this.touch(id);
    return session;
  }

  addManualRelationship(dto: AddManualRelationShipDto): DbfSession {
    const session = this.getSession(dto.sessionId);

    if (!session.files.has(dto.sourceFile))
      throw new NotFoundException(
        `File is not in the session: ${dto.sourceFile}`,
      );
    if (!session.files.has(dto.targetFile))
      throw new NotFoundException(
        `File is not in the session: ${dto.targetFile}`,
      );

    const source = session.files.get(dto.sourceFile)!;
    const target = session.files.get(dto.targetFile)!;
    if (
      !source.header.fields.some((field) => field.name === dto.sourceField) ||
      !target.header.fields.some((field) => field.name === dto.targetField)
    )
      throw new BadRequestException(
        'Relationship fields must exist in the selected tables',
      );
    if (
      dto.sourceFile === dto.targetFile &&
      dto.sourceField === dto.targetField
    )
      throw new BadRequestException('A field cannot reference itself');
    const rel: ManualRelationship = {
      kind: 'manual',
      sourceFile: dto.sourceFile,
      sourceField: dto.sourceField,
      targetFile: dto.targetFile,
      targetField: dto.targetField,
      label: dto.label,
    };
    if (
      session.manualRels.some((r) => relationshipId(r) === relationshipId(rel))
    )
      throw new BadRequestException('This relationship already exists');

    return this.save({ ...session, manualRels: [...session.manualRels, rel] });
  }

  /** Switches a link off (kept in the list, left out of the export) or back on. */
  setRelationshipDisabled(
    id: SessionId,
    relId: string,
    disabled: boolean,
  ): DbfSession {
    const session = this.getSession(id);
    const disabledRels = new Set(session.disabledRels);
    if (disabled) disabledRels.add(relId);
    else disabledRels.delete(relId);
    return this.save({ ...session, disabledRels });
  }

  /** Removes a link the user added; detected links can only be disabled. */
  deleteManualRelationship(id: SessionId, relId: string): DbfSession {
    const session = this.getSession(id);
    const manualRels = session.manualRels.filter(
      (r) => relationshipId(r) !== relId,
    );
    if (manualRels.length === session.manualRels.length)
      throw new NotFoundException(
        'Manual relationship not found; detected relationships can be disabled but cannot be deleted',
      );
    const disabledRels = new Set(session.disabledRels);
    disabledRels.delete(relId);
    return this.save({ ...session, manualRels, disabledRels });
  }

  /** Re-reads one table with another encoding (null = back to code page mark / detection). */
  setFileEncoding(
    id: SessionId,
    fileName: FileName,
    encoding: string | null,
  ): DbfSession {
    const session = this.getSession(id);
    const source = session.sources.get(fileName);
    if (!source)
      throw new NotFoundException(`File is not in the session: ${fileName}`);

    const result = parseTable(
      fileName,
      source.dbf,
      source.memo,
      source.index,
      session.previewRows,
      encoding,
    );
    const files = new Map(session.files);
    files.set(fileName, result);
    const encodings = new Map(session.encodings);
    if (encoding) encodings.set(fileName, encoding);
    else encodings.delete(fileName);
    return this.save({ ...session, files, encodings });
  }

  /** Prevent uploads cleanup or session deletion while an import is reading its files. */
  retainSession(id: SessionId): () => void {
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    return () => {
      const active = this.active.get(id) ?? 0;
      if (active <= 1) this.active.delete(id);
      else this.active.set(id, active - 1);
      this.lastUsed.set(id, Date.now());
      this.touch(id);
    };
  }

  deleteSession(id: SessionId): void {
    if (this.active.has(id))
      throw new ConflictException(
        'Wait for the import to finish before deleting the session',
      );
    this.store.delete(id);
    this.lastUsed.delete(id);
    this.layouts.delete(id);
    if (SESSION_ID.test(id))
      fs.rmSync(sessionDir(id), { recursive: true, force: true });
    this.logger.log(`Session deleted: ${id}`);
  }

  // ------------------------------------------------------------ persistence

  private save(session: DbfSession): DbfSession {
    this.writeMeta(session);
    this.store.set(session.id, session);
    return session;
  }

  /** Move staged bytes into the session without copying large uploads or retaining their buffers. */
  private writeFiles(id: SessionId, sources: SourceFileMap): SourceFileMap {
    const root = sessionDir(id);
    let created = false;
    try {
      fs.mkdirSync(SESSION_ROOT, { recursive: true });
      fs.mkdirSync(root, { mode: 0o700 });
      created = true;
      fs.mkdirSync(path.join(root, 'tables'));
      const keep = (source: ByteSource, relative: string): DiskBytes => {
        const file = path.join(root, relative);
        if (Buffer.isBuffer(source))
          fs.writeFileSync(file, source, { mode: 0o600 });
        else if (path.dirname(source.path) === UPLOAD_ROOT)
          fs.renameSync(source.path, file);
        else fs.copyFileSync(source.path, file, fs.constants.COPYFILE_EXCL);
        const stored = diskBytes(file);
        if (stored.length !== source.length)
          throw new Error('Stored file size changed');
        return stored;
      };
      const layout: StoredFile[] = [];
      const stored = new Map<FileName, DbfSource>();
      let number = 0;
      for (const [fileName, source] of sources) {
        const base = path.join('tables', String(number++));
        const dbf = base + '.dbf';
        const table = keep(source.dbf, dbf);
        const memo = source.memo && {
          fileName: source.memo.fileName,
          format: source.memo.format,
          path: base + '.memo',
        };
        const index = source.index && {
          fileName: source.index.fileName,
          path: base + '.cdx',
        };
        stored.set(fileName, {
          dbf: table,
          memo:
            memo && source.memo
              ? {
                  fileName: memo.fileName,
                  format: memo.format,
                  buffer: keep(source.memo.buffer, memo.path),
                }
              : null,
          index:
            index && source.index
              ? {
                  fileName: index.fileName,
                  buffer: keep(source.index.buffer, index.path),
                }
              : null,
        });
        layout.push({ fileName, dbf, memo, index });
      }
      this.layouts.set(id, layout);
      return stored;
    } catch {
      if (created) this.deleteSession(id);
      throw new HttpException(
        'Could not persist the uploaded files. Check disk space and permissions.',
        507,
      );
    }
  }

  private writeMeta(session: DbfSession): void {
    const files = this.layouts.get(session.id);
    if (!files) throw new Error('Missing persisted session layout');
    const meta: StoredSession = {
      version: 1,
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      previewRows: session.previewRows,
      files,
      manualRels: session.manualRels,
      disabledRels: [...session.disabledRels],
      encodings: Object.fromEntries(session.encodings),
    };
    try {
      const target = path.join(sessionDir(session.id), META_FILE);
      // Write-then-rename, so a crash mid-write never leaves a half-written session.json.
      fs.writeFileSync(`${target}.tmp`, JSON.stringify(meta));
      fs.renameSync(`${target}.tmp`, target);
    } catch {
      throw new HttpException(
        'Could not persist session metadata. Check disk space and permissions.',
        507,
      );
    }
  }

  private restore(id: SessionId): DbfSession {
    const gone = new NotFoundException(
      `Session not found: ${id}; it may have expired. Upload the files again.`,
    );
    if (!SESSION_ID.test(id)) throw gone;

    const metaPath = path.join(sessionDir(id), META_FILE);
    let meta: StoredSession;
    try {
      if (Date.now() - fs.statSync(metaPath).mtimeMs > DISK_IDLE_MS) {
        this.deleteSession(id);
        throw gone;
      }
      const stored: unknown = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!isStoredSession(stored) || stored.id !== id) throw gone;
      meta = stored;
    } catch {
      throw gone;
    }

    try {
      const read = (relative: string): DiskBytes => {
        // Accept both Windows and Linux session layouts, but never leave this session.
        const root = path.resolve(sessionDir(id));
        const file = path.resolve(root, relative.replaceAll('\\', '/'));
        if (!file.startsWith(root + path.sep)) throw gone;
        return diskBytes(file);
      };
      const sources = new Map<FileName, DbfSource>();
      const files = new Map<FileName, ReturnType<typeof parseTable>>();
      // Older sessions saved only 20 preview rows. Upgrade them when restored so
      // reopening an existing upload shows the complete table too.
      const previewRows = Math.max(meta.previewRows, 100000);
      for (const f of meta.files) {
        const fileName = toFileName(f.fileName);
        const source: DbfSource = {
          dbf: read(f.dbf),
          memo: f.memo
            ? {
                fileName: f.memo.fileName,
                format: f.memo.format,
                buffer: read(f.memo.path),
              }
            : null,
          index: f.index
            ? { fileName: f.index.fileName, buffer: read(f.index.path) }
            : null,
        };
        sources.set(fileName, source);
        files.set(
          fileName,
          parseTable(
            fileName,
            source.dbf,
            source.memo,
            source.index,
            previewRows,
            meta.encodings[fileName] ?? null,
          ),
        );
      }

      const session: DbfSession = {
        id,
        retain: () => this.retainSession(id),
        createdAt: new Date(meta.createdAt),
        files,
        sources,
        manualRels: meta.manualRels,
        disabledRels: new Set(meta.disabledRels),
        encodings: new Map(
          Object.entries(meta.encodings).map(([k, v]) => [toFileName(k), v]),
        ),
        previewRows,
      };
      this.layouts.set(id, meta.files);
      try {
        this.writeMeta(session);
      } catch {
        this.logger.warn(`Could not save preview-row upgrade for session ${id}`);
      }
      this.store.set(id, session);
      this.logger.log(
        `Session restored from disk: ${id} | files: ${files.size}`,
      );
      return session;
    } catch {
      this.logger.warn(
        'Could not restore session ' +
          id +
          ': incomplete or invalid stored files',
      );
      throw gone;
    }
  }

  /** Keeps the disk copy alive while the session is being used. */
  private touch(id: SessionId): void {
    try {
      const now = new Date();
      fs.utimesSync(path.join(sessionDir(id), META_FILE), now, now);
    } catch {
      /* not stored on disk; nothing to keep alive */
    }
  }

  private evictIdle(): void {
    const cutoff = Date.now() - MEMORY_IDLE_MS;
    for (const [id, at] of this.lastUsed) {
      if (at < cutoff && !this.active.has(id)) {
        // Only memory is freed; the session comes back from disk on its next request.
        this.store.delete(id);
        this.lastUsed.delete(id);
        this.layouts.delete(id);
      }
    }
    this.sweepDisk();
  }

  private sweepDisk(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(SESSION_ROOT);
    } catch {
      return;
    }
    const cutoff = Date.now() - DISK_IDLE_MS;
    for (const name of entries) {
      if (!SESSION_ID.test(name) || this.active.has(toSessionId(name)))
        continue;
      try {
        if (
          fs.statSync(path.join(SESSION_ROOT, name, META_FILE)).mtimeMs < cutoff
        ) {
          fs.rmSync(path.join(SESSION_ROOT, name), {
            recursive: true,
            force: true,
          });
          this.logger.log(`Session expired: ${name}`);
        }
      } catch {
        // A folder without session.json is a failed upload; clear it too.
        fs.rmSync(path.join(SESSION_ROOT, name), {
          recursive: true,
          force: true,
        });
      }
    }
  }
}
