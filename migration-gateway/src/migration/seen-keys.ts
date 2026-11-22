import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { mkdirSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { UPLOAD_ROOT } from '../dbf/dbf-upload';

/** SCAN can repeat keys. Spill the exact fingerprint set to disk as the key count grows. */
export class SeenKeys {
  private readonly memory = new Set<string>();
  private file?: string;
  private db?: DatabaseSync;
  private insert?: StatementSync;

  constructor(private readonly memoryLimit = 16384) {}

  async add(key: Buffer): Promise<boolean> {
    const hash = createHash('sha256').update(key).digest('hex');
    if (this.memory.has(hash)) return false;
    if (!this.insert && this.memory.size < this.memoryLimit) {
      this.memory.add(hash);
      return true;
    }
    const insert = this.insert ?? (await this.spill());
    return Number(insert.run(Buffer.from(hash, 'hex')).changes) === 1;
  }

  private async spill(): Promise<StatementSync> {
    const { DatabaseSync } = await import('node:sqlite');
    mkdirSync(UPLOAD_ROOT, { recursive: true });
    this.file = path.join(UPLOAD_ROOT, randomUUID() + '.scan');
    const db = (this.db = new DatabaseSync(this.file));
    db.exec(
      'PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-8192;' +
        'CREATE TABLE seen (hash BLOB PRIMARY KEY) WITHOUT ROWID;',
    );
    const insert = db.prepare('INSERT OR IGNORE INTO seen (hash) VALUES (?)');
    db.exec('BEGIN');
    for (const hash of this.memory) insert.run(Buffer.from(hash, 'hex'));
    db.exec('COMMIT');
    this.memory.clear();
    return (this.insert = insert);
  }

  close(): void {
    try {
      this.db?.close();
    } finally {
      if (this.file) {
        try {
          unlinkSync(this.file);
        } catch {
          /* Startup reaps abandoned scan files. */
        }
      }
    }
  }
}
