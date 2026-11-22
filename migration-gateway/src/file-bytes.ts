import * as fs from 'node:fs';

export interface DiskBytes {
  readonly path: string;
  readonly length: number;
}

export type ByteSource = Buffer | DiskBytes;

export function diskBytes(file: string): DiskBytes {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error('Expected a regular source file');
  return { path: file, length: stat.size };
}

function readExactly(fd: number, offset: number, size: number): Buffer {
  const data = Buffer.allocUnsafe(size);
  for (let done = 0; done < size; ) {
    const count = fs.readSync(fd, data, done, size - done, offset + done);
    if (!count) throw new Error('Source file ended unexpectedly');
    done += count;
  }
  return data;
}

function checkRange(source: ByteSource, offset: number, size: number) {
  if (offset < 0 || size < 0 || offset + size > source.length)
    throw new Error('Source file ended unexpectedly');
}

export function readBytes(
  source: ByteSource,
  offset: number,
  size: number,
): Buffer {
  checkRange(source, offset, size);
  if (Buffer.isBuffer(source)) return source.subarray(offset, offset + size);
  const fd = fs.openSync(source.path, 'r');
  try {
    return readExactly(fd, offset, size);
  } finally {
    fs.closeSync(fd);
  }
}

/** Keep one descriptor open for a sequential scan, with a bounded read buffer. */
export function* readChunks(
  source: ByteSource,
  start: number,
  size: number,
  chunkSize: number,
): Generator<Buffer> {
  checkRange(source, start, size);
  const end = start + size;
  if (Buffer.isBuffer(source)) {
    for (let offset = start; offset < end; offset += chunkSize)
      yield source.subarray(offset, Math.min(end, offset + chunkSize));
    return;
  }
  const fd = fs.openSync(source.path, 'r');
  try {
    for (let offset = start; offset < end; offset += chunkSize)
      yield readExactly(fd, offset, Math.min(chunkSize, end - offset));
  } finally {
    fs.closeSync(fd);
  }
}
