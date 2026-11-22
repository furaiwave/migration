import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Res,
  StreamableFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { IsDefined, IsObject } from 'class-validator';
import type { Response } from 'express';
import { DbfUploadCleanup, dbfUploadStorage } from '../dbf/dbf-upload';
import { MAX_MIGRATION_BYTES } from '../migration/limits';
import { DataToolsService } from './data-tools.service';
import type { ToolsRequest } from './data-tools.types';
class StartToolsDto {
  @IsDefined() @IsObject() request!: ToolsRequest;
}
@Controller('dbf/tools')
export class DataToolsController {
  constructor(private readonly tools: DataToolsService) {}
  @Post('jobs')
  @HttpCode(202)
  start(@Body() input: StartToolsDto) {
    return this.tools.start(input.request);
  }
  @Get('jobs/:id') status(@Param('id') id: string) {
    return this.tools.status(id);
  }
  @Delete('jobs/:id') cancel(@Param('id') id: string) {
    return this.tools.cancel(id);
  }
  @Get('jobs/:id/export')
  async download(@Param('id') id: string) {
    const result = await this.tools.download(id);
    return new StreamableFile(result.stream, {
      type:
        result.format === 'csv'
          ? 'text/csv; charset=utf-8'
          : 'application/vnd.apache.parquet',
      disposition: 'attachment; filename="data.' + result.format + '"',
    });
  }
  @Post('integrity')
  @HttpCode(200)
  @UseInterceptors(
    DbfUploadCleanup,
    FilesInterceptor('files', 120, {
      storage: dbfUploadStorage(),
      limits: { fileSize: MAX_MIGRATION_BYTES, files: 120, fields: 0 },
    }),
  )
  async integrity(
    @UploadedFiles() files: Express.Multer.File[],
    @Res({ passthrough: true }) response: Response,
  ) {
    const abort = new AbortController();
    const close = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', close);
    try {
      return await this.tools.integrity(files, abort.signal);
    } finally {
      response.removeListener('close', close);
    }
  }
}
