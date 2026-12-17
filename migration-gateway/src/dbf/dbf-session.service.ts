import {
  Injectable,
  NotFoundException,
  Logger,
  BadRequestException,
  ConflictException,
  HttpException,
  Optional,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseTable } from './dbf-parse';
import { SESSION_ROOT, UPLOAD_ROOT } from './dbf-upload';
import { NativeConnectorService } from './native-connector.service';
import { diskBytes, type ByteSource, type DiskBytes } from '../file-bytes';
import {
  detach,
  ensureTempRoot,
  ownedEntries,
  wipePaths,
  type WipeSummary,
} from '../privacy/secure-wipe';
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
  FileName,
} from '../types/dbf-relationship.types';
import { relationshipId, toSessionId } from '../types/dbf-relationship.types';

/**
 * Sessions live in memory only. Their uploaded files sit in a temporary folder while the session
 * exists and are wiped (overwritten, then deleted) when it ends: on "New session" or "Clear data",
 * when the page is closed, when a new upload starts, after two idle hours, when the app exits, and,
 * after a crash, on the next start. Nothing is restored after a restart.
 */
const IDLE_MS = 2 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 5 * 60 * 1000;
// Ids end up in file paths; anything but a UUID is refused before touching the disk.
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sessionDir = (id: string): string => path.join(SESSION_ROOT, id);

@Injectable()
export class DbfSessionService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DbfSessionService.name);

  private readonly store = new Map<SessionId, DbfSession>();
  private readonly lastUsed = new Map<SessionId, number>();
  private readonly active = new Map<SessionId, number>();
  /** Wipes still running in the background; shutdown and "Clear data" wait for them. */
  private readonly wiping = new Set<Promise<WipeSummary>>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(@Optional() private readonly native?: NativeConnectorService) {}

  onModuleInit(): void {
    try {
      ensureTempRoot();
    } catch {
      this.logger.warn('Temporary folder is not writable');
    }
    // Whatever a crashed or killed run left behind.
    const leftovers = ownedEntries();
    if (leftovers.length > 0) {
      this.logger.log('Wiping temporary data left by a previous run');
      this.background(leftovers);
    }
    this.sweeper = setInterval(() => this.expireIdle(), SWEEP_EVERY_MS);
    this.sweeper.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.sweeper);
    for (const id of [...this.store.keys()]) this.forget(id);
    await Promise.allSettled([...this.wiping]);
    // Services have stopped their jobs by now: nothing in the folder is needed any more.
    await wipePaths(ownedEntries(), this.native).catch(() => undefined);
  }

  createSession(
    files: ParsedFileMap,
    sources: SourceFileMap,
    previewRows: number,
  ): DbfSession {
    // A new source replaces the previous ones (unless an import still reads them).
    for (const id of [...this.store.keys()])
      if (!this.active.has(id)) this.forget(id);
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
    this.store.set(id, session);
    this.lastUsed.set(id, Date.now());
    this.logger.log(`Session created: ${id} | files: ${files.size}`);
    return session;
  }

  getSession(id: SessionId): DbfSession {
    const session = this.store.get(id);
    if (!session)
      throw new NotFoundException(
        `Session not found: ${id}; it was closed or cleared. Upload the files again.`,
      );
    this.lastUsed.set(id, Date.now());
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

  /** Prevent session deletion while an import is reading its files. */
  retainSession(id: SessionId): () => void {
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    return () => {
      const active = this.active.get(id) ?? 0;
      if (active <= 1) this.active.delete(id);
      else this.active.set(id, active - 1);
      this.lastUsed.set(id, Date.now());
    };
  }

  deleteSession(id: SessionId): void {
    if (this.active.has(id))
      throw new ConflictException(
        'Wait for the import to finish before deleting the session',
      );
    this.forget(id);
  }

  /** The page was closed or reloaded: drop the session unless an import still needs it. */
  closeSession(id: SessionId): void {
    if (this.store.has(id) && !this.active.has(id)) this.forget(id);
  }

  /** True while an import reads a session's files. */
  hasActiveSessions(): boolean {
    return this.active.size > 0;
  }

  /** "Clear data": every session and every staged upload, overwritten and deleted. */
  async clearAll(): Promise<{ sessions: number; wipe: WipeSummary }> {
    if (this.active.size > 0)
      throw new ConflictException(
        'An import is still reading the uploaded tables. Stop it or wait for it to finish, then clear the data.',
      );
    const sessions = this.store.size;
    const targets = [...this.store.keys()].flatMap((id) => {
      this.store.delete(id);
      this.lastUsed.delete(id);
      return SESSION_ID.test(id) ? [detach(sessionDir(id))] : [];
    });
    await Promise.allSettled([...this.wiping]);
    // Data-tool jobs are cleared by their service; everything else here is ours.
    const wipe = await wipePaths(
      [...targets, ...ownedEntries({ tools: false })],
      this.native,
    );
    return { sessions, wipe };
  }

  // ------------------------------------------------------------ storage

  private save(session: DbfSession): DbfSession {
    this.store.set(session.id, session);
    return session;
  }

  private forget(id: SessionId): void {
    this.store.delete(id);
    this.lastUsed.delete(id);
    if (SESSION_ID.test(id)) this.background([detach(sessionDir(id))]);
    this.logger.log(`Session closed: ${id}`);
  }

  private background(targets: string[]): void {
    const done = wipePaths(targets, this.native);
    this.wiping.add(done);
    void done
      .then((summary) => {
        if (summary.failed > 0)
          this.logger.warn(
            `Could not wipe ${summary.failed} temporary entries; they are retried on exit`,
          );
      })
      .catch(() => this.logger.warn('Wiping temporary data failed'))
      .finally(() => this.wiping.delete(done));
  }

  private expireIdle(): void {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, at] of this.lastUsed)
      if (at < cutoff && !this.active.has(id)) this.forget(id);
  }

  /** Move staged bytes into the session without copying large uploads or retaining their buffers. */
  private writeFiles(id: SessionId, sources: SourceFileMap): SourceFileMap {
    const root = sessionDir(id);
    let created = false;
    try {
      ensureTempRoot();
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
      }
      return stored;
    } catch {
      if (created) this.deleteSession(id);
      throw new HttpException(
        'Could not store the uploaded files. Check disk space and permissions.',
        507,
      );
    }
  }
}
