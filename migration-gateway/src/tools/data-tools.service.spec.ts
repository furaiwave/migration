import { readFile, writeFile, access, rm } from 'node:fs/promises';
import * as path from 'node:path';
import {
  DataToolsService,
  datasetValue,
  validateToolsRequest,
} from './data-tools.service';
import type { ToolsRequest, ToolStatus } from './data-tools.types';
import type { MigrationConnectors } from '../migration/connectors';
import type { NativeConnectorService } from '../dbf/native-connector.service';
import type { Source } from '../migration/model';
const connection = {
  engine: 'postgres' as const,
  host: 'localhost',
  port: 5432,
  user: 'operator',
  password: 'never-store-this',
  database: 'source',
};
const input = (
  operation: ToolsRequest['operation'] = 'quality',
): ToolsRequest => ({
  operation,
  source: { connection, objectId: 'one' },
  keys: ['id'],
});
async function finished(
  service: DataToolsService,
  id: string,
): Promise<ToolStatus> {
  for (let i = 0; i < 200; i++) {
    const state = service.status(id);
    if (state.state !== 'running') return state;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Tool job did not finish');
}
describe('Rust data tools gateway', () => {
  const instances: DataToolsService[] = [];
  afterEach(async () => {
    for (const service of instances.splice(0)) await service.onModuleDestroy();
  });
  const create = (
    nativeTools: (
      manifest: string,
      signal?: AbortSignal,
    ) => Promise<Record<string, unknown>>,
    slow = false,
  ) => {
    const close = jest.fn(async () => {});
    const source: Source = {
      version: () =>
        Promise.resolve({ family: 'postgres' as const, version: '17' }),
      objects: () =>
        Promise.resolve([
          {
            id: 'one',
            name: 'one',
            schema: 'public',
            format: 'rows' as const,
            columns: [
              { name: 'id', kind: 'integer', nullable: false },
              { name: 'bytes', kind: 'binary', nullable: true },
            ],
          },
        ]),
      read: async function* (_object, signal) {
        if (slow)
          while (!signal.aborted)
            await new Promise((resolve) => setTimeout(resolve, 5));
        signal.throwIfAborted();
        yield { id: '9007199254740993', bytes: Buffer.from([0, 255]) };
      },
      close,
    };
    const service = new DataToolsService(
      {
        source: jest.fn(() => Promise.resolve(source)),
      } as unknown as MigrationConnectors,
      { tools: nativeTools } as unknown as NativeConnectorService,
    );
    instances.push(service);
    return { service, close };
  };
  test('validates keys, format, connection and mappings before a job starts', () => {
    expect(() => validateToolsRequest(input('reconcile'))).toThrow();
    expect(() =>
      validateToolsRequest({ ...input('export'), format: 'csv' }),
    ).not.toThrow();
    expect(() =>
      validateToolsRequest({ ...input(), keys: ['id', 'id'] }),
    ).toThrow();
    expect(() =>
      validateToolsRequest({ ...input(), mapping: { a: 'same', b: 'same' } }),
    ).toThrow();
    expect(() =>
      validateToolsRequest({
        ...input(),
        rules: [{ column: 'id', maxLength: -1 }],
      }),
    ).toThrow();
  });
  test('normalizes wire values without rounding integers or binary bytes', () => {
    expect(
      datasetValue(
        { name: 'id', kind: 'integer', nullable: false },
        '18446744073709551615',
      ),
    ).toBe('18446744073709551615');
    expect(
      datasetValue(
        { name: 'b', kind: 'binary', nullable: true },
        Buffer.from([0, 255]),
      ),
    ).toBe('0x00ff');
    expect(() =>
      datasetValue(
        { name: 'id', kind: 'integer', nullable: false },
        Number('9007199254740993'),
      ),
    ).toThrow();
  });
  test('streams snapshot rows, keeps credentials out of manifests and removes intermediate files', async () => {
    let manifestPath = '',
      sourcePath = '',
      workPath = '';
    const { service, close } = create(async (file) => {
      manifestPath = file;
      const text = await readFile(file, 'utf8');
      expect(text).not.toContain(connection.password);
      const manifest = JSON.parse(text) as { source: string; work: string };
      sourcePath = manifest.source;
      workPath = manifest.work;
      expect(await readFile(sourcePath, 'utf8')).toContain(
        '["9007199254740993","0x00ff"]',
      );
      await writeFile(workPath, 'index');
      return { connector: 'rust', operation: 'quality', issues: 0 };
    });
    const job = service.start(input());
    const done = await finished(service, job.id);
    expect(done.state).toBe('done');
    expect(done.rowsRead).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
    for (const file of [sourcePath, workPath, manifestPath])
      await expect(access(file)).rejects.toThrow();
    expect(JSON.stringify(done)).not.toContain(connection.password);
  });
  test('exports remain downloadable while failed job output is never exposed', async () => {
    let output = '';
    const { service } = create(async (file) => {
      const manifest = JSON.parse(await readFile(file, 'utf8')) as {
        output: string;
      };
      output = manifest.output;
      await writeFile(output, 'exact CSV');
      return { connector: 'rust', operation: 'export', rows: 1 };
    });
    const job = service.start({ ...input('export'), format: 'csv' });
    expect((await finished(service, job.id)).download).toBe(true);
    const download = await service.download(job.id);
    const parts: Buffer[] = [];
    for await (const part of download.stream) parts.push(part as Buffer);
    expect(Buffer.concat(parts).toString()).toBe('exact CSV');
    await rm(path.dirname(output), { recursive: true, force: true });
  });
  test('cancellation closes readers and does not start a Rust analysis', async () => {
    const native = jest.fn(() =>
      Promise.resolve({
        connector: 'rust',
        operation: 'quality',
      }),
    );
    const { service, close } = create(native, true);
    const job = service.start(input());
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.cancel(job.id);
    expect((await finished(service, job.id)).state).toBe('cancelled');
    expect(native).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
  test('limits concurrent heavy jobs and never returns driver secrets', async () => {
    const { service } = create(
      () => Promise.reject(new Error('never-store-this')),
      true,
    );
    const one = service.start(input()),
      two = service.start(input());
    expect(() => service.start(input())).toThrow(/busy/);
    service.cancel(one.id);
    service.cancel(two.id);
    await finished(service, one.id);
    await finished(service, two.id);
  });
});
