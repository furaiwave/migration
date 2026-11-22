import type { MigrationConnection } from '../migration/migration.types';
export interface DatasetInput {
  connection: MigrationConnection;
  objectId: string;
}
export interface QualityRule {
  column: string;
  required?: boolean;
  maxLength?: number;
  kind?: string;
  precision?: number;
  scale?: number;
  min?: string;
  max?: string;
}
export interface QualityReference {
  columns: string[];
  parent: DatasetInput;
  parentColumns: string[];
}
export interface ToolsRequest {
  operation: 'reconcile' | 'quality' | 'export' | 'schemaCompare';
  source: DatasetInput;
  target?: DatasetInput;
  keys?: string[];
  mapping?: Record<string, string>;
  rules?: QualityRule[];
  references?: QualityReference[];
  format?: 'csv' | 'parquet';
  sourceSchema?: string;
  targetSchema?: string;
}
export interface ToolStatus {
  id: string;
  operation: ToolsRequest['operation'];
  state: 'running' | 'done' | 'failed' | 'cancelled';
  phase:
    | 'readingSource'
    | 'readingTarget'
    | 'readingReferences'
    | 'analyzing'
    | 'finished';
  rowsRead: number;
  bytesRead: number;
  startedAt: string;
  finishedAt?: string;
  result?: Record<string, unknown>;
  error?: string;
  download?: boolean;
}
