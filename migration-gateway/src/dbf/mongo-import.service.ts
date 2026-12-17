import { startWithSession } from '../types/dbf-session.types';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  MongoClient,
  type Binary,
  type Db,
  type Decimal128,
  type Double,
  type Int32,
  type Long,
} from 'mongodb';
import {
  MongoExportService,
  MONGO_DELETE_BATCH,
  SYNC_KEYS_COLLECTION,
  type MongoOp,
} from './mongo-export.service';
import type { DbfRelationship } from '../types/dbf-relationship.types';
import type { DbfSession } from '../types/dbf-session.types';
import type {
  MongoConnectionInfo,
  MongoConnectionInput,
  MongoExportOptions,
  MongoExportPlan,
  MongoImportProgress,
  MongoImportResult,
  MongoImportStatus,
  MongoSyncCounts,
} from '../types/mongo-export.types';

const CONNECT_TIMEOUT_MS = 8000;
const JOB_TTL_MS = 60 * 60 * 1000;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export function describeMongoError(err: unknown): string {
  if (err instanceof BadRequestException) return err.message;
  const e =
    err && typeof err === 'object'
      ? (err as { name?: unknown; code?: unknown; codeName?: unknown })
      : {};
  if (e.name === 'MongoParseError' || e.name === 'MongoInvalidArgumentError')
    return 'Invalid MongoDB connection string. Check its format and connection options.';
  if (
    e.name === 'MongoServerSelectionError' ||
    e.name === 'MongoNetworkError' ||
    e.name === 'MongoNetworkTimeoutError'
  )
    return 'Cannot connect to MongoDB. Check the address, server availability and TLS settings.';
  if (e.code === 18 || e.codeName === 'AuthenticationFailed')
    return 'MongoDB rejected the username or password in the connection string';
  if (e.code === 13 || e.codeName === 'Unauthorized')
    return 'The MongoDB user does not have sufficient permissions.';
  if (e.code === 11000)
    return 'MongoDB rejected a duplicate key. Check source keys and the destination write mode.';
  return 'MongoDB operation failed. Check connection settings, permissions, data types and available space. Driver details are hidden to protect credentials and source values.';
}

function hintFor(err: unknown, options: MongoExportOptions): string | null {
  const code = (err as { code?: number } | null | undefined)?.code;
  if (code === 11000) {
    return options.writeMode === 'append'
      ? 'The collection already contains documents with these _id values. Choose "Replace collections" or "Sync" instead of "Append documents".'
      : 'The data contains duplicate values in a uniquely indexed field.';
  }
  if (code === 85 || code === 86)
    return 'An index with this name already exists with different fields. Choose "Replace collections" or delete it manually.';
  return null;
}

interface ImportJob {
  /** The upload session it reads; a reloaded page finds its way back through it. */
  readonly sessionId: string;
  readonly id: string;
  readonly database: string;
  readonly startedAt: number;
  state: MongoImportStatus['state'];
  progress: Mutable<Omit<MongoImportProgress, 'elapsedMs'>>;
  result?: MongoImportResult;
  error?: string;
  cancelRequested: boolean;
  finishedAt?: number;
  done?: Promise<void>;
}

class ImportCancelled extends Error {}

/** What a primary key can turn into (see toBson). */
type DocumentId =
  | string
  | boolean
  | Date
  | Int32
  | Long
  | Decimal128
  | Double
  | Binary
  | null;

interface AnyIdDocument {
  _id?: DocumentId;
  [field: string]: unknown;
}

@Injectable()
export class MongoImportService {
  private readonly logger = new Logger(MongoImportService.name);
  private readonly jobs = new Map<string, ImportJob>();

  /** Running jobs, so a reloaded page can reattach without anything kept in the browser. */
  running(): { sessionId: string; engine: string; jobId: string }[] {
    return [...this.jobs.values()]
      .filter((job) => job.state === 'running')
      .map((job) => ({
        sessionId: job.sessionId,
        engine: 'mongo' as const,
        jobId: job.id,
      }));
  }

  /** True while a job still runs ("Clear data" waits for it). */
  hasRunning(): boolean {
    return [...this.jobs.values()].some((job) => job.state === 'running');
  }

  /** "Clear data": statuses of finished jobs name tables and counts; drop them. */
  forgetFinished(): number {
    let forgotten = 0;
    for (const [id, job] of this.jobs)
      if (job.state !== 'running') {
        this.jobs.delete(id);
        forgotten++;
      }
    return forgotten;
  }

  private stopping = false;
  constructor(private readonly exportService: MongoExportService) {}
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    for (const job of this.jobs.values()) job.cancelRequested = true;
    await Promise.allSettled(
      [...this.jobs.values()].map((job) => job.done ?? Promise.resolve()),
    );
  }
  private checkRunning(): void {
    if (this.stopping)
      throw new ServiceUnavailableException('The import service is stopping');
  }

  async testConnection(
    input: MongoConnectionInput,
  ): Promise<MongoConnectionInfo> {
    const client = await this.connect(input);
    try {
      const admin = client.db('admin');
      const info = await admin.command({ buildInfo: 1 });
      // Listing databases needs a privilege a database-scoped user may not have.
      const databases = await admin
        .command({ listDatabases: 1, nameOnly: true })
        .then((r) => (r.databases as { name: string }[]).map((d) => d.name))
        .catch(() => []);
      return { serverVersion: String(info.version ?? 'unknown'), databases };
    } catch (err) {
      throw new BadRequestException(describeMongoError(err));
    } finally {
      await client.close().catch(() => {});
    }
  }

  async startImport(
    session: DbfSession,
    relationships: readonly DbfRelationship[],
    options: MongoExportOptions,
    input: MongoConnectionInput,
  ): Promise<MongoImportStatus> {
    return startWithSession(session, async (release) => {
      this.checkRunning();
      if (!options.database)
        throw new BadRequestException('Specify the destination database name');

      const { plan, ops } = this.exportService.operations(
        session,
        relationships,
        options,
      );
      const blocking = plan.quality.filter((q) => q.effect === 'fail');
      if (blocking.length > 0) {
        const list = blocking
          .slice(0, 3)
          .map((q) => `${q.table}.${q.column}: ${q.problem}`)
          .join('; ');
        throw new BadRequestException(
          `Data issues that would cause MongoDB to reject the import: ${blocking.length}. Fix them in the plan first (${list}${blocking.length > 3 ? '; …' : ''})`,
        );
      }

      const client = await this.connect(input);
      if (this.stopping) {
        await client.close().catch(() => {});
        this.checkRunning();
      }
      const collections = plan.collections.filter((c) => !c.excluded);
      const withDeleted = collections.filter(
        (c) => c.deletedCollection !== null,
      );
      const job: ImportJob = {
        sessionId: session.id,
        id: randomUUID(),
        database: options.database,
        startedAt: Date.now(),
        state: 'running',
        cancelRequested: false,
        progress: {
          phase: 'collections',
          collectionIndex: 0,
          collectionCount: collections.length + withDeleted.length,
          collection: null,
          collectionRowsDone: 0,
          collectionRows: 0,
          rowsDone: 0,
          rowsTotal: options.includeData
            ? collections.reduce((n, c) => n + c.rowCount, 0) +
              withDeleted.reduce((n, c) => n + c.deletedRows, 0)
            : 0,
          indexesDone: 0,
          indexesTotal: collections.reduce(
            (n, c) =>
              n + c.indexes.filter((ix) => ix.status === 'create').length,
            0,
          ),
        },
      };
      this.forgetOldJobs();
      this.jobs.set(job.id, job);
      job.done = this.run(
        job,
        plan,
        ops,
        client,
        options,
        input,
        session.id,
      ).finally(release);
      return this.statusOf(job);
    });
  }

  getStatus(jobId: string): MongoImportStatus {
    const job = this.jobs.get(jobId);
    if (!job)
      throw new NotFoundException(
        'Import not found; it finished over an hour ago or the backend was restarted',
      );
    return this.statusOf(job);
  }

  /** Stops after the operation in flight; collections loaded so far stay in MongoDB. */
  cancel(jobId: string): MongoImportStatus {
    const job = this.jobs.get(jobId);
    if (!job) throw new NotFoundException('Import not found');
    if (job.state === 'running') job.cancelRequested = true;
    return this.statusOf(job);
  }

  private async run(
    job: ImportJob,
    plan: MongoExportPlan,
    ops: Iterable<MongoOp>,
    client: MongoClient,
    options: MongoExportOptions,
    input: MongoConnectionInput,
    sessionId: string,
  ): Promise<void> {
    const db = client.db(job.database);
    const collections = plan.collections.filter((c) => !c.excluded);
    const rowCounts = new Map(
      collections.flatMap((c) => [
        [c.collection, c.rowCount] as const,
        ...(c.deletedCollection
          ? [[c.deletedCollection, c.deletedRows] as const]
          : []),
      ]),
    );
    const p = job.progress;
    const checkCancelled = () => {
      if (job.cancelRequested) throw new ImportCancelled();
    };
    const done: string[] = [];
    const finish = () => {
      if (p.collection && !done.includes(p.collection)) done.push(p.collection);
    };
    const sync = options.writeMode === 'sync';
    const counts = new Map<string, Mutable<MongoSyncCounts>>();
    const countsOf = (name: string) => {
      let c = counts.get(name);
      if (!c)
        counts.set(
          name,
          (c = {
            inserted: 0,
            updated: 0,
            unchanged: 0,
            deleted: 0,
            reloaded: false,
          }),
        );
      return c;
    };

    try {
      for (const op of ops) {
        checkCancelled();
        if (op.op === 'index') {
          if (p.phase !== 'indexes') {
            finish();
            p.phase = 'indexes';
          }
        } else if (op.table && op.table !== p.collection) {
          finish();
          p.collection = op.table;
          p.collectionIndex++;
          p.collectionRowsDone = 0;
          p.collectionRows = options.includeData
            ? (rowCounts.get(op.table) ?? 0)
            : 0;
        }
        await this.apply(db, op, sync ? countsOf : null);
        if (op.op === 'index') p.indexesDone++;
        if (op.rows) {
          p.collectionRowsDone += op.rows;
          p.rowsDone += op.rows;
        }
      }
      finish();
      checkCancelled();

      p.phase = 'verifying';
      const verified: Mutable<MongoImportResult['collections'][number]>[] = [];
      const verify = async (
        fileName: string,
        name: string,
        role: 'table' | 'deleted',
        expectedRows: number,
      ) => {
        checkCancelled();
        const importedRows = await db.collection(name).countDocuments({});
        checkCancelled();
        const expected = options.includeData ? expectedRows : 0;
        if (
          !Number.isSafeInteger(importedRows) ||
          importedRows < expected ||
          (options.writeMode === 'replace' && importedRows !== expected)
        )
          throw new BadRequestException(
            'Destination document count does not match the planned data.',
          );
        verified.push({
          fileName,
          collection: name,
          role,
          expectedRows: expected,
          importedRows,
          sync: sync ? countsOf(name) : undefined,
        });
      };
      for (const c of collections) {
        await verify(c.fileName, c.collection, 'table', c.rowCount);
        if (c.deletedCollection)
          await verify(
            c.fileName,
            c.deletedCollection,
            'deleted',
            c.deletedRows,
          );
      }

      const info = await client.db('admin').command({ buildInfo: 1 });
      checkCancelled();
      job.result = {
        database: job.database,
        serverVersion: String(info.version ?? 'unknown'),
        durationMs: Date.now() - job.startedAt,
        writeMode: options.writeMode,
        syncDeletes: options.syncDeletes,
        collections: verified,
        indexesCreated: p.indexesDone,
        warnings: plan.warnings,
      };
      job.state = 'done';
      this.logger.log(
        `Imported session ${sessionId} into MongoDB/${job.database} (${options.writeMode}) in ${job.result.durationMs} ms`,
      );
    } catch (err) {
      const partial =
        p.phase === 'collections' &&
        p.collection &&
        !done.includes(p.collection) &&
        p.collectionRowsDone > 0
          ? ` Collection "${p.collection}" was partially imported (${p.collectionRowsDone.toLocaleString('en-US')} of ${p.collectionRows.toLocaleString('en-US')} documents).`
          : '';
      const kept =
        (done.length > 0
          ? ` Previously imported collections remain in "${job.database}": ${done.join(', ')}.`
          : '') + partial;
      if (err instanceof ImportCancelled) {
        job.state = 'cancelled';
        job.error = `Import cancelled.${kept}`;
      } else {
        const hint = hintFor(err, options);
        const where =
          p.phase === 'indexes'
            ? ' Failed while creating indexes.'
            : p.collection
              ? ` Failed on collection "${p.collection}".`
              : '';
        job.state = 'failed';
        job.error = `${describeMongoError(err)}.${where}${hint ? ` ${hint}` : ''}${kept}`;
      }
      this.logger.warn(`Import ${job.id} ${job.state}: ${job.error}`);
    } finally {
      job.finishedAt = Date.now();
      await client.close().catch(() => {
        /* already closed */
      });
    }
  }

  private async apply(
    db: Db,
    op: MongoOp,
    countsOf: ((name: string) => Mutable<MongoSyncCounts>) | null,
  ): Promise<void> {
    // _id is whatever the primary key holds (number, text, date), not an ObjectId.
    const collection = db.collection<AnyIdDocument>(op.collection);
    switch (op.op) {
      case 'drop':
        await collection.drop().catch((err: { codeName?: string }) => {
          if (err.codeName !== 'NamespaceNotFound') throw err;
        });
        return;
      case 'create': {
        const exists = await db
          .listCollections({ name: op.collection }, { nameOnly: true })
          .hasNext();
        if (!exists) await db.createCollection(op.collection);
        return;
      }
      case 'clear':
        await collection.deleteMany({});
        if (countsOf) countsOf(op.collection).reloaded = true;
        return;
      case 'insert': {
        const result = await collection.insertMany([...op.docs], {
          ordered: true,
          writeConcern: { w: 'majority' },
        });
        if (!result.acknowledged || result.insertedCount !== op.docs.length)
          throw new BadRequestException(
            'MongoDB did not confirm every document insert.',
          );
        if (countsOf) countsOf(op.collection).inserted += result.insertedCount;
        return;
      }
      case 'upsert': {
        const result = await collection.bulkWrite(
          op.docs.map((d) => ({
            replaceOne: {
              filter: { _id: d._id as DocumentId },
              replacement: d,
              upsert: true,
            },
          })),
          { ordered: false },
        );
        if (countsOf) {
          const c = countsOf(op.collection);
          c.inserted += result.upsertedCount;
          c.updated += result.modifiedCount;
          c.unchanged += result.matchedCount - result.modifiedCount;
        }
        return;
      }
      case 'syncKeys':
        await collection.insertMany(
          op.ids.map((id) => ({ _id: id as DocumentId })),
          { ordered: false },
        );
        return;
      case 'syncDelete': {
        const gone = await collection
          .aggregate<{
            _id: DocumentId;
          }>([
            {
              $lookup: {
                from: SYNC_KEYS_COLLECTION,
                localField: '_id',
                foreignField: '_id',
                as: 'k',
              },
            },
            { $match: { k: { $size: 0 } } },
            { $project: { _id: 1 } },
          ])
          .toArray();
        for (let i = 0; i < gone.length; i += MONGO_DELETE_BATCH) {
          const result = await collection.deleteMany({
            _id: {
              $in: gone.slice(i, i + MONGO_DELETE_BATCH).map((d) => d._id),
            },
          });
          if (countsOf) countsOf(op.collection).deleted += result.deletedCount;
        }
        await db
          .collection(SYNC_KEYS_COLLECTION)
          .drop()
          .catch(() => {
            /* already gone */
          });
        return;
      }
      case 'index':
        await collection.createIndex(
          { ...op.keys },
          { name: op.name, unique: op.unique },
        );
        return;
    }
  }

  private statusOf(job: ImportJob): MongoImportStatus {
    return {
      jobId: job.id,
      state: job.state,
      database: job.database,
      progress: {
        ...job.progress,
        elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
      },
      result: job.result,
      error: job.error,
    };
  }

  private forgetOldJobs(): void {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== undefined && job.finishedAt < cutoff)
        this.jobs.delete(id);
    }
  }

  private async connect(input: MongoConnectionInput): Promise<MongoClient> {
    let client: MongoClient | undefined;
    try {
      client = new MongoClient(input.uri, {
        serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
        connectTimeoutMS: CONNECT_TIMEOUT_MS,
        appName: 'dbf-inspector',
      });
      await client.connect();
      return client;
    } catch (err) {
      await client?.close().catch(() => {});
      throw new BadRequestException(describeMongoError(err));
    }
  }
}
