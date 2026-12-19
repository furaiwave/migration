import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SqlImportService } from './sql-import.service';
import { DbfSessionService } from './dbf-session.service';
import { DbfRelationshipService } from './dbf.relationship.service';
import { toSessionId } from '../types/dbf-relationship.types';
import type {
  SqlConnectionInput,
  SqlDialect,
  SqlImportOptions,
} from '../types/sql-import.types';

/** Server fields are required unless the body names a SQLite file token instead. */
const server = ValidateIf((o: { file?: unknown }) => o.file === undefined);
class ConnectionDto implements SqlConnectionInput {
  @server @IsString() @IsNotEmpty() host!: string;
  @server @Type(() => Number) @IsInt() @Min(1) @Max(65535) port!: number;
  @server @IsString() @IsNotEmpty() user!: string;
  @server @IsString() password!: string;
  @server @IsString() @IsNotEmpty() database!: string;
  @server @IsBoolean() encrypt!: boolean;
  @server @IsBoolean() trustServerCertificate!: boolean;
  @IsOptional() @IsString() @Matches(/^sqlite-[0-9a-f]{32}$/) file?: string;
}
class OptionsDto {
  @IsIn(['replace', 'append']) writeMode: 'replace' | 'append' = 'append';
  @IsOptional() @IsBoolean() includeData = true;
  @IsOptional() @IsBoolean() foreignKeys = true;
  @IsOptional() @IsBoolean() keepDeleted = true;
  @IsOptional() @IsBoolean() indexes = true;
  @IsOptional() @IsBoolean() emptyStringsAsNull = false;
  @IsOptional() @IsBoolean() orphansAsNull = false;
}
class ImportDto extends ConnectionDto {
  @IsIn(['replace', 'append']) writeMode: 'replace' | 'append' = 'append';
  @IsOptional() @IsBoolean() includeData = true;
  @IsOptional() @IsBoolean() foreignKeys = true;
  @IsOptional() @IsBoolean() keepDeleted = true;
  @IsOptional() @IsBoolean() indexes = true;
  @IsOptional() @IsBoolean() emptyStringsAsNull = false;
  @IsOptional() @IsBoolean() orphansAsNull = false;
}
const dialectOf = (value: string): SqlDialect => {
  if (value !== 'postgres' && value !== 'mssql' && value !== 'sqlite')
    throw new BadRequestException('Unsupported SQL engine');
  return value;
};
const SERVER_FIELDS = [
  'host',
  'port',
  'user',
  'password',
  'database',
  'encrypt',
  'trustServerCertificate',
] as const;
/** A SQLite connection is only its file token; a server connection never has one. */
const connectionOf = (
  dialect: SqlDialect,
  dto: ConnectionDto,
): SqlConnectionInput => {
  if (dialect !== 'sqlite') {
    if (dto.file !== undefined)
      throw new BadRequestException(
        'A file belongs only to SQLite connections',
      );
    return dto;
  }
  if (dto.file === undefined)
    throw new BadRequestException('Invalid SQLite file');
  if (SERVER_FIELDS.some((field) => dto[field] !== undefined))
    throw new BadRequestException('A SQLite connection takes only a file');
  // Host and credentials are unused for SQLite; the service reads only the token.
  return { file: dto.file } as SqlConnectionInput;
};
const optionsOf = (dto: OptionsDto): SqlImportOptions => ({
  writeMode: dto.writeMode,
  includeData: dto.includeData,
  foreignKeys: dto.foreignKeys,
  keepDeleted: dto.keepDeleted,
  indexes: dto.indexes,
  emptyStringsAsNull: dto.emptyStringsAsNull,
  orphansAsNull: dto.orphansAsNull,
  syncDeletes: false,
  overrides: {},
});
@Controller('dbf')
export class SqlImportController {
  constructor(
    private readonly imports: SqlImportService,
    private readonly sessions: DbfSessionService,
    private readonly relationships: DbfRelationshipService,
  ) {}
  private context(id: string) {
    const session = this.sessions.getSession(toSessionId(id));
    const links = this.relationships
      .buildGraph(session.files, session.manualRels, session.disabledRels)
      .relationships.filter((r) => !r.disabled);
    return { session, links };
  }
  @Post('sql/:dialect/test-connection')
  @HttpCode(200)
  test(@Param('dialect') dialect: string, @Body() dto: ConnectionDto) {
    const engine = dialectOf(dialect);
    return this.imports.testConnection(engine, connectionOf(engine, dto));
  }
  @Post('session/:id/sql/:dialect/plan')
  @HttpCode(200)
  plan(
    @Param('id') id: string,
    @Param('dialect') dialect: string,
    @Body() dto: OptionsDto,
  ) {
    const { session, links } = this.context(id);
    return this.imports.prepare(
      session,
      links,
      optionsOf(dto),
      dialectOf(dialect),
    ).plan;
  }
  @Post('session/:id/sql/:dialect/import')
  @HttpCode(200)
  start(
    @Param('id') id: string,
    @Param('dialect') dialect: string,
    @Body() dto: ImportDto,
  ) {
    const engine = dialectOf(dialect);
    const connection = connectionOf(engine, dto);
    const { session, links } = this.context(id);
    return this.imports.startImport(
      session,
      links,
      optionsOf(dto),
      engine,
      connection,
    );
  }
  @Get('sql/:dialect/import/:jobId')
  status(@Param('dialect') dialect: string, @Param('jobId') id: string) {
    return this.imports.getStatus(dialectOf(dialect), id);
  }
  @Delete('sql/:dialect/import/:jobId')
  @HttpCode(200)
  cancel(@Param('dialect') dialect: string, @Param('jobId') id: string) {
    return this.imports.cancel(dialectOf(dialect), id);
  }
}
