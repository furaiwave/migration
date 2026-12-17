import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Body,
  Param,
  UploadedFiles,
  UseInterceptors,
  HttpCode,
  HttpStatus,
  BadRequestException,
  StreamableFile,
  HttpException,
  NotFoundException,
  Query,
  Res,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { diskBytes } from '../file-bytes';
import { MAX_MIGRATION_BYTES } from '../migration/limits';
import { DbfUploadCleanup, dbfUploadStorage } from './dbf-upload';
import type { Express, Response } from 'express';
import { DbfService, MAX_TABLES } from './dbf.service';
import type { DbfFilePreview, ParseMultipleResult } from './dbf.service';
import { MAX_PREVIEW_ROWS, toPreview } from './dbf-parse';
import {
  browseTable,
  BrowseCancelledError,
  MAX_BROWSE_LIMIT,
  MAX_SEARCH_LENGTH,
  type BrowseResult,
} from './dbf-browse';
import { isSupportedEncoding } from '../addon';
import { DbfSessionService } from './dbf-session.service';
import { DbfRelationshipService } from './dbf.relationship.service';
import { MysqlExportService } from './mysql-export.service';
import { MysqlImportService } from './mysql-import.service';
import { MongoExportService } from './mongo-export.service';
import { MongoImportService } from './mongo-import.service';
import type {
  MongoConnectionInfo,
  MongoExportPlan,
  MongoImportStatus,
} from '../types/mongo-export.types';
import type {
  DbfRelationship,
  DbfRelationshipGraph,
} from '../types/dbf-relationship.types';
import type { DbfSession } from '../types/dbf-session.types';
import type {
  MysqlConnectionInfo,
  MysqlConnectionInput,
  MysqlExportOptions,
  MysqlExportPlan,
  MysqlImportStatus,
  MysqlWriteMode,
} from '../types/mysql-export.types';
import { toSessionId, toFileName } from '../types/dbf-relationship.types';
import {
  IsOptional,
  IsInt,
  Min,
  Max,
  IsString,
  IsBoolean,
  Matches,
  IsNotEmpty,
  IsObject,
  IsIn,
  MaxLength,
} from 'class-validator';
import { normalizeOverrides } from './mysql-types';
import { Type } from 'class-transformer';

class ParseQueryDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PREVIEW_ROWS)
  @Type(() => Number)
  previewRows?: number;
}

/** One window of a table; search, sort and letter apply to the whole table. */
class BrowseRowsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_BROWSE_LIMIT)
  limit?: number;
  @IsOptional() @IsString() @MaxLength(MAX_SEARCH_LENGTH) search?: string;
  /** Column to search in; omitted = all text, number and date columns. */
  @IsOptional() @IsString() @MaxLength(128) column?: string;
  @IsOptional() @IsString() @MaxLength(128) sort?: string;
  @IsOptional() @IsIn(['asc', 'desc']) dir?: 'asc' | 'desc';
  @IsOptional() @IsString() @MaxLength(16) letter?: string;
  @IsOptional() @IsString() @MaxLength(128) letterColumn?: string;
  @IsOptional()
  @Matches(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, {
    message: 'locale must be a language tag such as uk or en-US',
  })
  locale?: string;
}

class AddManualRelDto {
  @IsString() sessionId!: string;
  @IsString() sourceFile!: string;
  @IsString() sourceField!: string;
  @IsString() targetFile!: string;
  @IsString() targetField!: string;
  @IsOptional()
  @IsString()
  label?: string;
}

class ToggleRelationshipDto {
  @IsBoolean() disabled!: boolean;
}

class FileEncodingDto {
  /** A TextDecoder label, or null to go back to the code page mark / detection. */
  @IsOptional() @IsString() encoding!: string | null;
}

class MysqlExportDto {
  @IsOptional()
  @Matches(/^[A-Za-z0-9_]{0,64}$/, {
    message:
      'Database name: Latin letters, digits and underscores only, up to 64 characters',
  })
  database?: string;
  @IsOptional() @IsBoolean() includeData?: boolean;
  @IsOptional() @IsBoolean() foreignKeys?: boolean;
  @IsOptional() @IsIn(['replace', 'append', 'sync']) writeMode?: MysqlWriteMode;
  @IsOptional() @IsBoolean() syncDeletes?: boolean;
  @IsOptional() @IsBoolean() keepDeleted?: boolean;
  @IsOptional() @IsBoolean() indexes?: boolean;
  @IsOptional() @IsBoolean() emptyStringsAsNull?: boolean;
  @IsOptional() @IsBoolean() orphansAsNull?: boolean;
  // Free-form here; normalizeOverrides checks every name and type before they reach DDL.
  @IsOptional() @IsObject() overrides?: Record<string, unknown>;
}

class MysqlConnectionDto {
  @IsString() @IsNotEmpty() host!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(65535) port!: number;
  @IsString() @IsNotEmpty() user!: string;
  @IsOptional() @IsString() password?: string;
}

class MysqlImportDto extends MysqlExportDto {
  @IsString() @IsNotEmpty() host!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(65535) port!: number;
  @IsString() @IsNotEmpty() user!: string;
  @IsOptional() @IsString() password?: string;
}

// mongodb:// or mongodb+srv:// — the driver checks the rest and says what is wrong.
const MONGO_URI = /^mongodb(\+srv)?:\/\/\S+$/;
const MONGO_URI_MESSAGE =
  'The connection string must start with mongodb:// or mongodb+srv://';

class MongoConnectionDto {
  @IsString() @Matches(MONGO_URI, { message: MONGO_URI_MESSAGE }) uri!: string;
}

class MongoImportDto extends MysqlExportDto {
  @IsString() @Matches(MONGO_URI, { message: MONGO_URI_MESSAGE }) uri!: string;
}

function toConnection(dto: MysqlConnectionDto): MysqlConnectionInput {
  return {
    host: dto.host,
    port: dto.port,
    user: dto.user,
    password: dto.password ?? '',
  };
}

function toExportOptions(dto: MysqlExportDto): MysqlExportOptions {
  return {
    database: dto.database || undefined,
    includeData: dto.includeData ?? true,
    foreignKeys: dto.foreignKeys ?? true,
    writeMode: dto.writeMode ?? 'replace',
    syncDeletes: dto.syncDeletes ?? false,
    keepDeleted: dto.keepDeleted ?? true,
    indexes: dto.indexes ?? true,
    emptyStringsAsNull: dto.emptyStringsAsNull ?? false,
    orphansAsNull: dto.orphansAsNull ?? false,
    overrides: normalizeOverrides(dto.overrides),
  };
}

@Controller('dbf')
export class DbfController {
  constructor(
    private readonly dbfService: DbfService,
    private readonly sessionService: DbfSessionService,
    private readonly relationshipService: DbfRelationshipService,
    private readonly mysqlExportService: MysqlExportService,
    private readonly mysqlImportService: MysqlImportService,
    private readonly mongoExportService: MongoExportService,
    private readonly mongoImportService: MongoImportService,
  ) {}

  @Post('parse-multiple')
  @HttpCode(HttpStatus.OK)
  // Every table may bring an .fpt/.dbt memo file and a .cdx index file along.
  @UseInterceptors(
    DbfUploadCleanup,
    FilesInterceptor('files', MAX_TABLES * 3, {
      storage: dbfUploadStorage(),
      // Browsers send UTF-8 names; interpreting them as latin1 corrupts non-ASCII filenames.
      defParamCharset: 'utf8',
      fileFilter: (_req, file, cb) => {
        const ok = /\.(dbf|fpt|dbt|cdx)$/i.test(file.originalname);
        cb(
          ok
            ? null
            : new BadRequestException(
                `Unsupported table, memo or index file: ${file.originalname}`,
              ),
          ok,
        );
      },
      limits: {
        fileSize: MAX_MIGRATION_BYTES + 1,
        fields: 1,
        fieldSize: 1024,
        parts: MAX_TABLES * 3 + 2,
      },
    }),
  )
  parseMultiple(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() dto: ParseQueryDto,
  ): ParseMultipleResult {
    if (!files?.length) throw new BadRequestException('No files were uploaded');

    return this.dbfService.parseMultipleFiles(
      files.map((f) => ({
        originalName: f.originalname,
        buffer: diskBytes(f.path),
        size: f.size,
      })),
      dto.previewRows,
    );
  }

  /** The whole session as the upload returned it; lets a reloaded page pick up where it was. */
  @Get('session/:id')
  getSession(@Param('id') id: string): ParseMultipleResult {
    const session = this.sessionService.getSession(toSessionId(id));
    return {
      sessionId: session.id,
      files: [...session.files.entries()].map(([fileName, result]) =>
        toPreview(fileName, result),
      ),
      graph: this.graphOf(session),
    };
  }

  /** sendBeacon from a closing or reloading page: its session is wiped (unless an import runs). */
  @Post('session/:id/close')
  @HttpCode(HttpStatus.NO_CONTENT)
  closeFromBeacon(@Param('id') id: string): void {
    this.sessionService.closeSession(toSessionId(id));
  }

  @Get('session/:id/graph')
  getGraph(@Param('id') id: string): DbfRelationshipGraph {
    return this.dbfService.getSessionGraph(id);
  }

  @Post('session/relationship')
  @HttpCode(HttpStatus.OK)
  addRelationship(@Body() dto: AddManualRelDto): DbfRelationshipGraph {
    const session = this.sessionService.addManualRelationship({
      sessionId: toSessionId(dto.sessionId),
      sourceFile: toFileName(dto.sourceFile.toUpperCase()),
      sourceField: dto.sourceField,
      targetFile: toFileName(dto.targetFile.toUpperCase()),
      targetField: dto.targetField,
      label: dto.label,
    });
    return this.graphOf(session);
  }

  @Patch('session/:id/relationship/:relId')
  toggleRelationship(
    @Param('id') id: string,
    @Param('relId') relId: string,
    @Body() dto: ToggleRelationshipDto,
  ): DbfRelationshipGraph {
    const session = this.sessionService.getSession(toSessionId(id));
    if (
      !this.graphOf(session).relationships.some(
        (relationship) => relationship.id === relId,
      )
    )
      throw new BadRequestException('Relationship not found in this session');
    return this.graphOf(
      this.sessionService.setRelationshipDisabled(
        toSessionId(id),
        relId,
        dto.disabled,
      ),
    );
  }

  @Delete('session/:id/relationship/:relId')
  @HttpCode(HttpStatus.OK)
  deleteRelationship(
    @Param('id') id: string,
    @Param('relId') relId: string,
  ): DbfRelationshipGraph {
    return this.graphOf(
      this.sessionService.deleteManualRelationship(toSessionId(id), relId),
    );
  }

  @Get('session/:id/file/:fileName/rows')
  async browseRows(
    @Param('id') id: string,
    @Param('fileName') fileName: string,
    @Query() dto: BrowseRowsDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BrowseResult> {
    const session = this.sessionService.getSession(toSessionId(id));
    const name = toFileName(fileName);
    const result = session.files.get(name);
    const source = session.sources.get(name);
    if (!result || !source)
      throw new NotFoundException(`File is not in the session: ${name}`);
    const known = new Set(
      result.header.fields.filter((f) => !f.system).map((f) => f.name),
    );
    for (const column of [dto.column, dto.sort, dto.letterColumn])
      if (column && !known.has(column))
        throw new BadRequestException(`Unknown column: ${column}`);

    // A newer request (the user typed on) closes this one; the scan behind it then stops.
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    const release = session.retain?.() ?? (() => {});
    try {
      return await browseTable(
        result,
        source,
        {
          offset: dto.offset ?? 0,
          limit: dto.limit ?? 200,
          search: dto.search ?? '',
          column: dto.column || null,
          sort: dto.sort || null,
          desc: dto.dir === 'desc',
          letter: dto.letter || null,
          letterColumn: dto.letterColumn || null,
          locale: dto.locale ?? 'en',
        },
        controller.signal,
      );
    } catch (error) {
      if (error instanceof BrowseCancelledError)
        throw new HttpException('Request cancelled', 499);
      throw error;
    } finally {
      release();
    }
  }

  @Patch('session/:id/file/:fileName/encoding')
  setFileEncoding(
    @Param('id') id: string,
    @Param('fileName') fileName: string,
    @Body() dto: FileEncodingDto,
  ): { file: DbfFilePreview; graph: DbfRelationshipGraph } {
    const encoding = dto.encoding || null;
    if (encoding !== null && !isSupportedEncoding(encoding))
      throw new BadRequestException(`Unsupported encoding: ${encoding}`);
    const name = toFileName(fileName);
    const session = this.sessionService.setFileEncoding(
      toSessionId(id),
      name,
      encoding,
    );
    return {
      file: toPreview(name, session.files.get(name)!),
      graph: this.graphOf(session),
    };
  }

  @Post('session/:id/mysql/plan')
  @HttpCode(HttpStatus.OK)
  mysqlPlan(
    @Param('id') id: string,
    @Body() dto: MysqlExportDto,
  ): MysqlExportPlan {
    const session = this.sessionService.getSession(toSessionId(id));
    return this.mysqlExportService.plan(
      session,
      this.activeRelationships(session),
      toExportOptions(dto),
    );
  }

  @Post('session/:id/mysql/export')
  @HttpCode(HttpStatus.OK)
  mysqlExport(
    @Param('id') id: string,
    @Body() dto: MysqlExportDto,
  ): StreamableFile {
    const session = this.sessionService.getSession(toSessionId(id));
    const options = toExportOptions(dto);
    const stream = this.mysqlExportService.exportSql(
      session,
      this.activeRelationships(session),
      options,
    );
    const release = session.retain?.();
    if (release) stream.once('close', release);
    return new StreamableFile(stream, {
      type: 'application/sql; charset=utf-8',
      disposition: `attachment; filename="${options.database ?? 'data_export'}.sql"`,
    });
  }

  @Post('mysql/test-connection')
  @HttpCode(HttpStatus.OK)
  mysqlTestConnection(
    @Body() dto: MysqlConnectionDto,
  ): Promise<MysqlConnectionInfo> {
    return this.mysqlImportService.testConnection(toConnection(dto));
  }

  @Post('session/:id/mysql/import')
  @HttpCode(HttpStatus.OK)
  mysqlImport(
    @Param('id') id: string,
    @Body() dto: MysqlImportDto,
  ): Promise<MysqlImportStatus> {
    const session = this.sessionService.getSession(toSessionId(id));
    return this.mysqlImportService.startImport(
      session,
      this.activeRelationships(session),
      toExportOptions(dto),
      toConnection(dto),
    );
  }

  @Get('mysql/import/:jobId')
  mysqlImportStatus(@Param('jobId') jobId: string): MysqlImportStatus {
    return this.mysqlImportService.getStatus(jobId);
  }

  @Delete('mysql/import/:jobId')
  @HttpCode(HttpStatus.OK)
  cancelMysqlImport(@Param('jobId') jobId: string): MysqlImportStatus {
    return this.mysqlImportService.cancel(jobId);
  }

  @Post('session/:id/mongo/plan')
  @HttpCode(HttpStatus.OK)
  mongoPlan(
    @Param('id') id: string,
    @Body() dto: MysqlExportDto,
  ): MongoExportPlan {
    const session = this.sessionService.getSession(toSessionId(id));
    return this.mongoExportService.plan(
      session,
      this.activeRelationships(session),
      toExportOptions(dto),
    );
  }

  @Post('session/:id/mongo/export')
  @HttpCode(HttpStatus.OK)
  mongoExport(
    @Param('id') id: string,
    @Body() dto: MysqlExportDto,
  ): StreamableFile {
    const session = this.sessionService.getSession(toSessionId(id));
    const options = toExportOptions(dto);
    const stream = this.mongoExportService.exportScript(
      session,
      this.activeRelationships(session),
      options,
    );
    const release = session.retain?.();
    if (release) stream.once('close', release);
    return new StreamableFile(stream, {
      type: 'text/javascript; charset=utf-8',
      disposition: `attachment; filename="${options.database ?? 'data_export'}.js"`,
    });
  }

  @Post('mongo/test-connection')
  @HttpCode(HttpStatus.OK)
  mongoTestConnection(
    @Body() dto: MongoConnectionDto,
  ): Promise<MongoConnectionInfo> {
    return this.mongoImportService.testConnection({ uri: dto.uri });
  }

  @Post('session/:id/mongo/import')
  @HttpCode(HttpStatus.OK)
  mongoImport(
    @Param('id') id: string,
    @Body() dto: MongoImportDto,
  ): Promise<MongoImportStatus> {
    const session = this.sessionService.getSession(toSessionId(id));
    return this.mongoImportService.startImport(
      session,
      this.activeRelationships(session),
      toExportOptions(dto),
      { uri: dto.uri },
    );
  }

  @Get('mongo/import/:jobId')
  mongoImportStatus(@Param('jobId') jobId: string): MongoImportStatus {
    return this.mongoImportService.getStatus(jobId);
  }

  @Delete('mongo/import/:jobId')
  @HttpCode(HttpStatus.OK)
  cancelMongoImport(@Param('jobId') jobId: string): MongoImportStatus {
    return this.mongoImportService.cancel(jobId);
  }

  @Delete('session/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  closeSession(@Param('id') id: string): void {
    this.sessionService.deleteSession(toSessionId(id));
  }

  private graphOf(session: DbfSession): DbfRelationshipGraph {
    return this.relationshipService.buildGraph(
      session.files,
      session.manualRels,
      session.disabledRels,
    );
  }

  /** Links that go into the MySQL plan: everything the user has not switched off. */
  private activeRelationships(session: DbfSession): readonly DbfRelationship[] {
    return this.graphOf(session).relationships.filter((r) => !r.disabled);
  }
}
