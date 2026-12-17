import {
  Injectable,
  Logger,
  BadRequestException,
  PayloadTooLargeException,
} from '@nestjs/common';
import type { ByteSource } from '../file-bytes';
import { MAX_MIGRATION_BYTES } from '../migration/limits';
import { memoFormatOf } from '../memo';
import { cdxFileOf } from '../cdx';
import { DbfSessionService } from './dbf-session.service';
import { DbfRelationshipService } from './dbf.relationship.service';
import {
  DEFAULT_PREVIEW_ROWS,
  parseTable,
  toPreview,
  type DbfFilePreview,
} from './dbf-parse';
import {
  IndexSource,
  MemoSource,
  ParsedFileMap,
  SourceFileMap,
} from '../types/dbf-session.types';
import { DbfRelationshipGraph } from '../types/dbf-relationship.types';
import { toFileName, toSessionId } from '../types/dbf-relationship.types';

export interface UploadedDbfFile {
  readonly originalName: string;
  readonly buffer: ByteSource;
  readonly size: number;
}

export type { DbfFilePreview } from './dbf-parse';

/** Maximum DBF tables per session; accompanying memo and index files are counted separately. */
export const MAX_TABLES = 30;

export interface ParseMultipleResult {
  readonly sessionId: string;
  readonly files: readonly DbfFilePreview[];
  readonly graph: DbfRelationshipGraph;
}

const baseName = (fileName: string): string =>
  fileName.replace(/\.[^.]+$/, '').toUpperCase();

@Injectable()
export class DbfService {
  private readonly logger = new Logger(DbfService.name);

  constructor(
    private readonly sessionService: DbfSessionService,
    private readonly relationShipService: DbfRelationshipService,
  ) {}

  parseMultipleFiles(
    files: UploadedDbfFile[],
    previewRows: number = DEFAULT_PREVIEW_ROWS,
  ): ParseMultipleResult {
    if (
      files.reduce((size, file) => size + file.buffer.length, 0) >
      MAX_MIGRATION_BYTES
    )
      throw new PayloadTooLargeException(
        'Uploaded table files exceed the 1 TB limit',
      );

    const dbfFiles = files.filter((f) => /\.dbf$/i.test(f.originalName));
    if (dbfFiles.length === 0)
      throw new BadRequestException('At least one table file is required');

    if (dbfFiles.length > MAX_TABLES)
      throw new BadRequestException(
        `A maximum of ${MAX_TABLES} table files is allowed per session`,
      );

    const seenNames = new Set<string>();
    for (const f of dbfFiles) {
      const name = f.originalName.toUpperCase();
      if (seenNames.has(name))
        throw new BadRequestException(
          `Two tables have the same name: ${name}. Upload them in separate sessions.`,
        );
      seenNames.add(name);
    }

    // Side files belong to the table with the same base name: CLIENTS.FPT / CLIENTS.CDX ↔ CLIENTS.DBF.
    const memoByBase = new Map<string, MemoSource>();
    const indexByBase = new Map<string, IndexSource>();
    for (const f of files) {
      const format = memoFormatOf(f.originalName);
      if (format && memoByBase.has(baseName(f.originalName)))
        throw new BadRequestException(
          'More than one memo file matches ' + f.originalName,
        );
      if (format)
        memoByBase.set(baseName(f.originalName), {
          fileName: f.originalName.toUpperCase(),
          format,
          buffer: f.buffer,
        });
      if (
        cdxFileOf(f.originalName) &&
        indexByBase.has(baseName(f.originalName))
      )
        throw new BadRequestException(
          'More than one index file matches ' + f.originalName,
        );
      if (cdxFileOf(f.originalName))
        indexByBase.set(baseName(f.originalName), {
          fileName: f.originalName.toUpperCase(),
          buffer: f.buffer,
        });
    }
    const dbfBases = new Set(dbfFiles.map((f) => baseName(f.originalName)));
    const orphans = [...memoByBase.entries(), ...indexByBase.entries()]
      .filter(([base]) => !dbfBases.has(base))
      .map(([, m]) => m.fileName);
    if (orphans.length > 0)
      throw new BadRequestException(
        `No matching table file for: ${orphans.join(', ')}`,
      );

    const named = dbfFiles.map(
      (file) =>
        [
          toFileName(file.originalName.toUpperCase()),
          file,
          memoByBase.get(baseName(file.originalName)) ?? null,
          indexByBase.get(baseName(file.originalName)) ?? null,
        ] as const,
    );

    const parsedMap: ParsedFileMap = new Map(
      named.map(([fileName, file, memo, index]) => {
        const extras = [memo?.fileName, index?.fileName]
          .filter(Boolean)
          .map((n) => ` + ${n}`)
          .join('');
        this.logger.log(`Parsing: ${fileName} (${file.size} bytes)${extras}`);
        return [
          fileName,
          parseTable(fileName, file.buffer, memo, index, previewRows, null),
        ] as const;
      }),
    );
    const sources: SourceFileMap = new Map(
      named.map(
        ([fileName, file, memo, index]) =>
          [fileName, { dbf: file.buffer, memo, index }] as const,
      ),
    );

    const session = this.sessionService.createSession(
      parsedMap,
      sources,
      previewRows,
    );
    const graph = this.relationShipService.buildGraph(
      parsedMap,
      session.manualRels,
      session.disabledRels,
    );

    const filePreview: DbfFilePreview[] = [...parsedMap.entries()].map(
      ([fileName, result]) => toPreview(fileName, result),
    );

    return { sessionId: session.id, files: filePreview, graph };
  }

  getSessionGraph(sessionId: string): DbfRelationshipGraph {
    const session = this.sessionService.getSession(toSessionId(sessionId));
    return this.relationShipService.buildGraph(
      session.files,
      session.manualRels,
      session.disabledRels,
    );
  }
}
