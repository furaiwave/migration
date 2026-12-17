import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  writeFile,
  stat,
  readdir,
} from 'node:fs/promises';
import * as path from 'node:path';
import { MigrationConnectors } from '../migration/connectors';
import { validateConnection } from '../migration/migration.service';
import type { MigrationColumn } from '../migration/migration.types';
import { MigrationError } from '../migration/model';
import { MAX_MIGRATION_BYTES } from '../migration/limits';
import { NativeConnectorService } from '../dbf/native-connector.service';
import { SESSION_ROOT } from '../dbf/dbf-upload';
import { wipePaths } from '../privacy/secure-wipe';
import type {
  DatasetInput,
  ToolsRequest,
  ToolStatus,
} from './data-tools.types';
interface Job {
  status: ToolStatus;
  abort: AbortController;
  directory?: string;
  output?: string;
  format?: string;
  timer?: NodeJS.Timeout;
  done?: Promise<void>;
}
const ROOT = path.join(SESSION_ROOT, '.tools');
const TTL = 60 * 60 * 1000;
const MAX_ROW = 64 * 1024 * 1024;
const invalid = () => new BadRequestException('Invalid data tools request');
function stringArray(value: unknown, max = 512): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every(
      (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 1024,
    ) &&
    new Set(value).size === value.length
  );
}
export function validateToolsRequest(input: ToolsRequest): void {
  if (
    !input ||
    !['reconcile', 'quality', 'export', 'schemaCompare'].includes(
      input.operation,
    )
  )
    throw invalid();
  const dataset = (value: DatasetInput | undefined) => {
    if (
      !value ||
      typeof value.objectId !== 'string' ||
      value.objectId.length > 2048
    )
      throw invalid();
    validateConnection(value.connection);
  };
  dataset(input.source);
  if (input.operation === 'reconcile' || input.operation === 'schemaCompare')
    dataset(input.target);
  if (input.keys !== undefined && !stringArray(input.keys)) throw invalid();
  if (input.operation === 'reconcile' && !input.keys?.length)
    throw new BadRequestException(
      'Choose primary key columns before reconciliation',
    );
  if (
    input.operation === 'export' &&
    !['csv', 'parquet'].includes(input.format ?? '')
  )
    throw invalid();
  if (
    input.mapping !== undefined &&
    (typeof input.mapping !== 'object' ||
      input.mapping === null ||
      Array.isArray(input.mapping) ||
      Object.entries(input.mapping).length > 512 ||
      Object.entries(input.mapping).some(
        ([k, v]) => !k || typeof v !== 'string' || !v || v.length > 1024,
      ) ||
      new Set(Object.values(input.mapping)).size !==
        Object.values(input.mapping).length)
  )
    throw invalid();
  for (const schema of [input.sourceSchema, input.targetSchema])
    if (
      schema !== undefined &&
      (typeof schema !== 'string' ||
        schema.length > 128 ||
        schema.includes('\0'))
    )
      throw invalid();
  if (
    input.rules !== undefined &&
    (!Array.isArray(input.rules) || input.rules.length > 512)
  )
    throw invalid();
  for (const rule of input.rules ?? []) {
    if (
      !rule ||
      typeof rule.column !== 'string' ||
      !rule.column ||
      rule.column.length > 1024
    )
      throw invalid();
    if (rule.required !== undefined && typeof rule.required !== 'boolean')
      throw invalid();
    if (
      rule.kind !== undefined &&
      ![
        'text',
        'integer',
        'decimal',
        'float',
        'binary',
        'json',
        'date',
        'datetime',
        'boolean',
      ].includes(rule.kind)
    )
      throw invalid();
    for (const n of [rule.maxLength, rule.precision, rule.scale])
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 0 || n > MAX_ROW))
        throw invalid();
    for (const n of [rule.min, rule.max])
      if (n !== undefined && (typeof n !== 'string' || n.length > 10000))
        throw invalid();
  }
  if (
    input.references !== undefined &&
    (!Array.isArray(input.references) || input.references.length > 32)
  )
    throw invalid();
  for (const reference of input.references ?? []) {
    if (
      !reference ||
      !stringArray(reference.columns) ||
      !stringArray(reference.parentColumns) ||
      !reference.columns.length ||
      reference.columns.length !== reference.parentColumns.length
    )
      throw invalid();
    dataset(reference.parent);
  }
}
export function datasetValue(
  column: MigrationColumn,
  value: unknown,
): string | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) {
    if (column.kind !== 'binary')
      throw new MigrationError(
        'Unexpected binary value in a non-binary column',
      );
    return '0x' + value.toString('hex');
  }
  if (column.kind === 'json' && typeof value === 'object')
    return JSON.stringify(value);
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) ||
      column.kind === 'decimal' ||
      (column.kind === 'integer' && !Number.isSafeInteger(value)))
  )
    throw new MigrationError('A source number cannot be represented exactly');
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return String(value);
  throw new MigrationError('Unsupported source value');
}
@Injectable()
export class DataToolsService {
  private readonly jobs = new Map<string, Job>();
  private active = 0;
  constructor(
    private readonly connectors: MigrationConnectors,
    private readonly native: NativeConnectorService,
  ) {}
  private async directory() {
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    return mkdtemp(path.join(ROOT, 'job-'));
  }
  /** Exports and row indexes hold source data: overwritten, then deleted. */
  private discard(target: string): Promise<unknown> {
    return wipePaths([target], this.native).catch(() => undefined);
  }
  async onModuleInit() {
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    // Nothing survives a restart: job folders left by a previous run are wiped.
    for (const entry of await readdir(ROOT, { withFileTypes: true }))
      if (entry.isDirectory() && /^job-[A-Za-z0-9]+$/.test(entry.name))
        await this.discard(path.join(ROOT, entry.name));
  }
  /** True while a tool still reads or writes data. */
  hasRunning(): boolean {
    return [...this.jobs.values()].some((j) => j.status.state === 'running');
  }
  /** "Clear data": finished jobs and their exports. */
  async clearAll(): Promise<number> {
    let cleared = 0;
    for (const [id, job] of this.jobs) {
      if (job.status.state === 'running') continue;
      clearTimeout(job.timer);
      this.jobs.delete(id);
      if (job.directory) await this.discard(job.directory);
      cleared++;
    }
    return cleared;
  }
  async onModuleDestroy() {
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.abort.abort();
    }
    await Promise.allSettled(
      [...this.jobs.values()].flatMap((job) => (job.done ? [job.done] : [])),
    );
  }
  start(input: ToolsRequest): ToolStatus {
    validateToolsRequest(input);
    if (this.active >= 2 || this.jobs.size >= 100)
      throw new ServiceUnavailableException(
        'Data tools are busy; retry after an active job finishes',
      );
    const status: ToolStatus = {
      id: randomUUID(),
      operation: input.operation,
      state: 'running',
      phase: 'readingSource',
      rowsRead: 0,
      bytesRead: 0,
      startedAt: new Date().toISOString(),
    };
    const job: Job = { status, abort: new AbortController() };
    this.jobs.set(status.id, job);
    this.active++;
    job.done = this.execute(job, structuredClone(input));
    return structuredClone(status);
  }
  status(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException('Data tools job expired');
    return structuredClone(job.status);
  }
  cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException('Data tools job expired');
    if (job.status.state === 'running') job.abort.abort();
    return this.status(id);
  }
  async download(id: string) {
    const job = this.jobs.get(id);
    if (!job || job.status.state !== 'done' || !job.output)
      throw new NotFoundException('Export is not available');
    await stat(job.output).catch(() => {
      throw new NotFoundException('Export is not available');
    });
    clearTimeout(job.timer);
    this.expire(job);
    return { stream: createReadStream(job.output), format: job.format! };
  }
  private expire(job: Job) {
    job.timer = setTimeout(() => {
      this.jobs.delete(job.status.id);
      if (job.directory) void this.discard(job.directory);
    }, TTL);
    job.timer.unref();
  }
  private async snapshot(
    job: Job,
    input: DatasetInput,
    file: string,
    mapping?: Record<string, string>,
  ) {
    const source = await this.connectors.source(input.connection);
    try {
      job.abort.signal.throwIfAborted();
      const objects = await source.objects();
      const object = objects.find((o) => o.id === input.objectId);
      if (!object)
        throw new BadRequestException(
          'Selected source object no longer exists',
        );
      let columns = object.columns;
      if (mapping) {
        const reverse = new Map(
          Object.entries(mapping).map(([a, b]) => [b, a]),
        );
        columns = object.columns.map((c) => ({
          ...c,
          name: reverse.get(c.name) ?? c.name,
        }));
      }
      if (
        !columns.length ||
        columns.length > 512 ||
        new Set(columns.map((c) => c.name)).size !== columns.length
      )
        throw new BadRequestException(
          'Dataset columns are empty, duplicated or exceed the 512 column limit',
        );
      const handle = await open(file, 'wx', 0o600);
      try {
        let buffer = JSON.stringify({ columns }) + '\n';
        for await (const row of source.read(object, job.abort.signal)) {
          job.abort.signal.throwIfAborted();
          const values = object.columns.map((c) =>
            datasetValue(c, row[c.name]),
          );
          const line = JSON.stringify(values) + '\n';
          const bytes = Buffer.byteLength(line);
          if (bytes > MAX_ROW)
            throw new BadRequestException('A dataset row exceeds 64 MiB');
          job.status.bytesRead += bytes;
          if (job.status.bytesRead > MAX_MIGRATION_BYTES)
            throw new BadRequestException(
              'Data tools input exceeds the 1 TB limit',
            );
          job.status.rowsRead++;
          buffer += line;
          if (Buffer.byteLength(buffer) >= 256 * 1024) {
            await handle.writeFile(buffer);
            buffer = '';
          }
        }
        if (buffer) await handle.writeFile(buffer);
      } finally {
        await handle.close();
      }
    } finally {
      await source.close();
    }
  }
  private async execute(job: Job, input: ToolsRequest) {
    let finalState: ToolStatus['state'] = 'failed';
    try {
      job.directory = await this.directory();
      const file = (name: string) => path.join(job.directory!, name);
      if (input.operation === 'schemaCompare') {
        job.status.phase = 'analyzing';
        job.status.result = await this.native.schemaCompare(
          input.source.connection,
          input.target!.connection,
          input.sourceSchema,
          input.targetSchema,
          job.abort.signal,
        );
      } else {
        const source = file('source.ndjson');
        await this.snapshot(job, input.source, source);
        let manifest: Record<string, unknown>;
        if (input.operation === 'reconcile') {
          job.status.phase = 'readingTarget';
          const target = file('target.ndjson');
          await this.snapshot(job, input.target!, target, input.mapping);
          manifest = {
            operation: 'reconcile',
            source,
            target,
            keys: input.keys,
            work: file('index.sqlite'),
          };
        } else if (input.operation === 'quality') {
          job.status.phase = 'readingReferences';
          const references: {
            columns: string[];
            parent: string;
            parentColumns: string[];
          }[] = [];
          for (const [i, ref] of (input.references ?? []).entries()) {
            const parent = file('parent-' + i + '.ndjson');
            await this.snapshot(job, ref.parent, parent);
            references.push({
              columns: ref.columns,
              parent,
              parentColumns: ref.parentColumns,
            });
          }
          manifest = {
            operation: 'quality',
            source,
            keys: input.keys ?? [],
            rules: input.rules ?? [],
            references,
            work: file('index.sqlite'),
          };
        } else {
          job.output = file('data.' + input.format!);
          job.format = input.format;
          manifest = {
            operation: 'export',
            source,
            output: job.output,
            format: input.format,
          };
        }
        job.abort.signal.throwIfAborted();
        job.status.phase = 'analyzing';
        const manifestPath = file('manifest.json');
        await writeFile(manifestPath, JSON.stringify(manifest), {
          mode: 0o600,
          flag: 'wx',
        });
        job.status.result = await this.native.tools(
          manifestPath,
          job.abort.signal,
        );
      }
      job.abort.signal.throwIfAborted();
      finalState = 'done';
      job.status.download = !!job.output;
    } catch (error) {
      finalState = job.abort.signal.aborted ? 'cancelled' : 'failed';
      if (!job.abort.signal.aborted)
        job.status.error =
          error instanceof BadRequestException ||
          error instanceof ServiceUnavailableException ||
          error instanceof MigrationError
            ? error.message
            : 'Data tools failed. Check source permissions, available disk space and the Rust connector.';
    } finally {
      // Remove intermediate row files immediately; only successful download artifacts remain.
      if (job.directory) {
        for (const entry of await readdir(job.directory).catch(() => [])) {
          const full = path.join(job.directory, entry);
          if (finalState === 'done' && full === job.output) continue;
          await this.discard(full);
        }
        if (finalState !== 'done' || !job.output)
          await this.discard(job.directory);
      }
      if (job.abort.signal.aborted) {
        finalState = 'cancelled';
        job.status.result = undefined;
        job.status.download = false;
        if (job.directory) await this.discard(job.directory);
      }
      job.status.state = finalState;
      job.status.phase = 'finished';
      job.status.finishedAt = new Date().toISOString();
      this.active--;
      this.expire(job);
    }
  }
  async integrity(files: Express.Multer.File[], signal?: AbortSignal) {
    if (!files?.length || files.length > 120)
      throw new BadRequestException(
        'Choose DBF files and their memo/index companions',
      );
    const names = new Set<string>();
    for (const file of files) {
      if (
        !/\.(dbf|fpt|dbt|cdx)$/i.test(file.originalname) ||
        names.has(file.originalname.toLowerCase())
      )
        throw new BadRequestException(
          'Duplicate or unsupported integrity filename',
        );
      names.add(file.originalname.toLowerCase());
    }
    if (this.active >= 2)
      throw new ServiceUnavailableException(
        'Data tools are busy; retry shortly',
      );
    this.active++;
    let directory: string | undefined;
    try {
      directory = await this.directory();
      const manifest = path.join(directory, 'manifest.json');
      await writeFile(
        manifest,
        JSON.stringify({
          operation: 'integrity',
          files: files.map((file) => ({
            name: file.originalname,
            path: file.path,
          })),
        }),
        { mode: 0o600, flag: 'wx' },
      );
      return await this.native.tools(manifest, signal);
    } finally {
      this.active--;
      if (directory) await this.discard(directory);
    }
  }
}
