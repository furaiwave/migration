import {
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { DbfSessionService } from '../dbf/dbf-session.service';
import { NativeConnectorService } from '../dbf/native-connector.service';
import { MysqlImportService } from '../dbf/mysql-import.service';
import { MongoImportService } from '../dbf/mongo-import.service';
import { SqlImportService } from '../dbf/sql-import.service';
import { RedisImportService } from '../dbf/redis-import.service';
import { MigrationService } from '../migration/migration.service';
import { DataToolsService } from '../tools/data-tools.service';

export interface PrivacyClearResult {
  /** Upload sessions closed. */
  readonly sessions: number;
  /** Finished transfer and data-tool jobs forgotten. */
  readonly jobs: number;
  /** Which engine overwrote the files before deleting them. */
  readonly engine: 'rust' | 'node';
  readonly files: number;
  readonly bytes: number;
  /** Entries that could not be removed now; they are retried when the app exits. */
  readonly failed: number;
}

/** The "Clear data" button: everything the server holds about the user's data, gone. */
@Controller('dbf/privacy')
export class PrivacyController {
  constructor(
    private readonly sessions: DbfSessionService,
    private readonly tools: DataToolsService,
    private readonly mysql: MysqlImportService,
    private readonly mongo: MongoImportService,
    private readonly sql: SqlImportService,
    private readonly redis: RedisImportService,
    private readonly migration: MigrationService,
    private readonly native: NativeConnectorService,
  ) {}

  /** Lets the page say whether files are overwritten by the Rust connector. */
  @Get('status')
  status(): { secureWipe: 'rust' | 'node'; persistent: false } {
    return {
      secureWipe: this.native.available ? 'rust' : 'node',
      persistent: false,
    };
  }

  /**
   * What is still running, so a reloaded page can reattach to it. The browser keeps no job ids;
   * the server holds them only in memory while the job runs.
   */
  @Get('running')
  running(): {
    fileImports: { sessionId: string; engine: string; jobId: string }[];
    migrationJob: string | null;
  } {
    return {
      fileImports: [this.mysql, this.mongo, this.sql, this.redis].flatMap(
        (service) => service.running(),
      ),
      migrationJob: this.migration.running()[0] ?? null,
    };
  }

  @Post('clear')
  @HttpCode(HttpStatus.OK)
  async clear(): Promise<PrivacyClearResult> {
    const jobServices = [
      this.mysql,
      this.mongo,
      this.sql,
      this.redis,
      this.migration,
    ];
    if (
      this.sessions.hasActiveSessions() ||
      this.tools.hasRunning() ||
      jobServices.some((service) => service.hasRunning())
    )
      throw new ConflictException(
        'A transfer or data tool is still running. Stop it or wait for it to finish, then clear the data.',
      );
    const { sessions, wipe } = await this.sessions.clearAll();
    const jobs =
      (await this.tools.clearAll()) +
      jobServices.reduce((sum, service) => sum + service.forgetFinished(), 0);
    return {
      sessions,
      jobs,
      engine:
        wipe.files || wipe.failed
          ? wipe.engine
          : this.native.available
            ? 'rust'
            : 'node',
      files: wipe.files,
      bytes: wipe.bytes,
      failed: wipe.failed,
    };
  }
}
