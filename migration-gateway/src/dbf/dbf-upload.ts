import {
  Injectable,
  HttpException,
  PayloadTooLargeException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { StorageEngine } from 'multer';
import {
  createWriteStream,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { Transform, pipeline } from 'node:stream';
import { finalize } from 'rxjs';
import { MAX_MIGRATION_BYTES } from '../migration/limits';

export const SESSION_ROOT = path.resolve(
  process.env.DBF_SESSION_DIR ??
    path.join(os.tmpdir(), 'dbf-inspector-sessions'),
);
export const UPLOAD_ROOT = path.join(SESSION_ROOT, '.uploads');
const uploadName = /^[0-9a-f-]{36}\.(?:upload|scan)$/;
const uploads = new WeakMap<Request, { bytes: number; paths: Set<string> }>();

async function remove(file: string) {
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function sweepAbandonedUploads(cutoff: number) {
  try {
    for (const entry of readdirSync(UPLOAD_ROOT, { withFileTypes: true })) {
      if (!entry.isFile() || !uploadName.test(entry.name)) continue;
      const file = path.join(UPLOAD_ROOT, entry.name);
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
    }
  } catch {
    /* A missing staging directory or pending cleanup is safe. */
  }
}

/** Stream multipart files to staging on the same volume as persisted sessions. */
export function dbfUploadStorage(limit = MAX_MIGRATION_BYTES): StorageEngine {
  return {
    _handleFile(req, file, callback) {
      let upload = uploads.get(req);
      if (!upload) {
        upload = { bytes: 0, paths: new Set() };
        uploads.set(req, upload);
      }
      try {
        mkdirSync(UPLOAD_ROOT, { recursive: true });
      } catch {
        callback(
          new HttpException(
            'Could not create upload storage. Check disk space and permissions.',
            507,
          ),
        );
        return;
      }
      const filename = randomUUID() + '.upload';
      const destination = UPLOAD_ROOT;
      const filePath = path.join(destination, filename);
      file.path = filePath;
      upload.paths.add(filePath);
      const budget = upload;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, next) {
          budget.bytes += chunk.length;
          if (budget.bytes > limit)
            next(
              new PayloadTooLargeException(
                'Uploaded table files exceed the 1 TB limit',
              ),
            );
          else next(null, chunk);
        },
      });
      const output = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
      // Multer owns the input stream and handles its errors/abort, so do not destroy it from pipeline.
      const inputError = (error: Error) => meter.destroy(error);
      file.stream.once('error', inputError);
      pipeline(meter, output, (error) => {
        file.stream.removeListener('error', inputError);
        if (error) {
          file.stream.unpipe(meter);
          file.stream.resume();
          void remove(filePath).catch(() => {});
          if (!file.stream.errored)
            callback(
              error instanceof HttpException
                ? error
                : new HttpException(
                    'Could not store the upload. Check disk space and permissions.',
                    507,
                  ),
            );
          return;
        }
        callback(null, {
          destination,
          filename,
          path: filePath,
          size: output.bytesWritten,
        });
      });
      file.stream.pipe(meter);
    },
    _removeFile(_req, file, callback) {
      void remove(file.path).then(() => callback(null), callback);
    },
  };
}

@Injectable()
export class DbfUploadCleanup implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<Request>();
    return next.handle().pipe(
      finalize(() => {
        const upload = uploads.get(request);
        if (!upload) return;
        uploads.delete(request);
        for (const file of upload.paths) void remove(file).catch(() => {});
      }),
    );
  }
}
