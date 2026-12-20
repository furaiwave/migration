import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { isSupportedEncoding } from '../addon';
import { dbfFolderTables, dbfTable, type DbfFolderListing } from '../dbf-files';
import { NativeConnectorService } from './native-connector.service';
import { describeTable, type EditableTable } from './dbf-edit';
import {
  appendRecord,
  readRows,
  setDeleted,
  startEditing,
  updateRecord,
  type EditRow,
} from './dbf-write';

/**
 * Editing DBF tables in place: desktop only, by the token of a file the user picked, or by a folder
 * token and the name of a table directly inside it.
 */

class FolderDto {
  @IsString() @Matches(/^dbfdir-[0-9a-f]{32}$/) folder!: string;
}

class TableDto {
  @IsOptional() @IsString() @Matches(/^dbf-[0-9a-f]{32}$/) file?: string;
  @IsOptional() @IsString() @Matches(/^dbfdir-[0-9a-f]{32}$/) folder?: string;
  @IsOptional() @IsString() @MaxLength(255) table?: string;
  /** For tables without a code page mark, the encoding the user confirmed. */
  @IsOptional() @IsString() @MaxLength(40) encoding?: string;
}

class RowsDto extends TableDto {
  @Type(() => Number) @IsInt() @Min(0) offset = 0;
  @Type(() => Number) @IsInt() @Min(1) @Max(500) limit = 200;
  @IsOptional() @IsString() @MaxLength(200) search = '';
  @IsOptional() @IsString() @MaxLength(128) column?: string;
  @IsIn(['live', 'deleted', 'all']) deleted: 'live' | 'deleted' | 'all' = 'all';
}

class ValuesDto extends TableDto {
  @IsObject() values!: Record<string, string>;
}

class UpdateDto extends ValuesDto {
  @Type(() => Number) @IsInt() @Min(1) recno!: number;
  @IsString() @MaxLength(64) version!: string;
}

class DeleteDto extends TableDto {
  @Type(() => Number) @IsInt() @Min(1) recno!: number;
  @IsString() @MaxLength(64) version!: string;
  @IsBoolean() deleted!: boolean;
}

function encodingOf(dto: TableDto): string | null {
  if (!dto.encoding) return null;
  if (!isSupportedEncoding(dto.encoding))
    throw new BadRequestException(`Unsupported encoding: ${dto.encoding}`);
  return dto.encoding;
}

function valuesOf(dto: ValuesDto): Record<string, string> {
  const entries = Object.entries(dto.values);
  if (entries.length > 255) throw new BadRequestException('Too many values');
  if (entries.some(([, v]) => typeof v !== 'string' || v.length > 65536))
    throw new BadRequestException('Values must be text');
  return dto.values;
}

@Controller('dbf/edit')
export class DbfEditController {
  constructor(private readonly connector: NativeConnectorService) {}

  /** The tables of a folder the user added, to choose one to open. */
  @Post('folder')
  folder(@Body() dto: FolderDto): DbfFolderListing {
    return dbfFolderTables(dto.folder);
  }

  @Post('open')
  open(@Body() dto: TableDto): EditableTable {
    const { path } = dbfTable(dto);
    const table = describeTable(path, encodingOf(dto));
    // Each opening is a new editing session, and its first change gets a fresh backup.
    startEditing(path);
    return table;
  }

  @Post('rows')
  rows(@Body() dto: RowsDto): Promise<{ total: number; rows: EditRow[] }> {
    return readRows(dbfTable(dto).path, {
      offset: dto.offset,
      limit: dto.limit,
      search: dto.search ?? '',
      column: dto.column || null,
      deleted: dto.deleted,
      encoding: encodingOf(dto),
    });
  }

  @Post('update')
  update(@Body() dto: UpdateDto): Promise<EditRow> {
    return updateRecord(
      dbfTable(dto).path,
      {
        recno: dto.recno,
        version: dto.version,
        values: valuesOf(dto),
        encoding: encodingOf(dto),
      },
      this.connector,
    );
  }

  @Post('append')
  append(@Body() dto: ValuesDto): Promise<EditRow> {
    return appendRecord(
      dbfTable(dto).path,
      {
        values: valuesOf(dto),
        encoding: encodingOf(dto),
      },
      this.connector,
    );
  }

  @Post('delete')
  remove(@Body() dto: DeleteDto): Promise<EditRow> {
    return setDeleted(
      dbfTable(dto).path,
      {
        recno: dto.recno,
        version: dto.version,
        deleted: dto.deleted,
        encoding: encodingOf(dto),
      },
      this.connector,
    );
  }
}
