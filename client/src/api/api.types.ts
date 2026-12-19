import { translate } from "@/i18n";
declare const __brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [__brand]: B };

export type SessionId = Brand<string, "SessionId">;
export type FileName = Brand<string, "FileName">;
export const asSessionId = (s: string): SessionId => s as SessionId;
export const asFileName = (s: string): FileName => s as FileName;

/** '0' is Visual FoxPro's hidden _NullFlags field; '@' and 'O' are dBASE 7 Timestamp and Double. */
export type DbfFieldTypeCode =
  | "C"
  | "N"
  | "F"
  | "D"
  | "T"
  | "L"
  | "M"
  | "B"
  | "G"
  | "P"
  | "Y"
  | "I"
  | "V"
  | "Q"
  | "+"
  | "0"
  | "@"
  | "O";

export const FIELD_TYPE_LABELS = {
  get C() {
    return translate("Character");
  },
  get N() {
    return translate("Numeric");
  },
  get F() {
    return translate("Float");
  },
  get D() {
    return translate("Date");
  },
  get T() {
    return translate("Date and time");
  },
  get L() {
    return translate("Boolean");
  },
  M: "Memo",
  B: "Double",
  G: "General (OLE)",
  P: "Picture",
  get Y() {
    return translate("Currency");
  },
  get I() {
    return translate("Integer");
  },
  V: "Varchar",
  Q: "Varbinary",
  get "+"() {
    return translate("Auto increment");
  },
  get "0"() {
    return translate("NULL flags");
  },
  get "@"() {
    return translate("Timestamp");
  },
  O: "Double",
} as const satisfies Record<DbfFieldTypeCode, string>;

export type FieldCategory = "text" | "number" | "temporal" | "boolean" | "blob";

export const fieldCategory = (t: DbfFieldTypeCode): FieldCategory => {
  switch (t) {
    case "C":
    case "V":
      return "text";
    case "N":
    case "F":
    case "B":
    case "Y":
    case "I":
    case "+":
    case "O":
      return "number";
    case "D":
    case "T":
    case "@":
      return "temporal";
    case "L":
      return "boolean";
    case "M":
    case "G":
    case "P":
    case "Q":
    case "0":
      return "blob";
    default:
      return "text";
  }
};

export interface DbfFieldDescriptor {
  readonly name: string;
  readonly type: DbfFieldTypeCode;
  readonly length: number;
  readonly decimalCount: number;
  readonly offset: number;
  /** Visual FoxPro: the field may hold NULL. */
  readonly nullable?: boolean;
  /** Visual FoxPro system field (_NullFlags): bookkeeping, not data. */
  readonly system?: boolean;
}

export interface DbfTableFlags {
  readonly hasStructuralCdx: boolean;
  readonly hasMemoField: boolean;
  readonly isDatabase: boolean;
}

export interface DbfLastUpdate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

export interface DbfHeader {
  readonly typeByte: number;
  readonly typeName: string;
  readonly hasMemo: boolean;
  readonly lastUpdate: DbfLastUpdate;
  readonly recordCount: number;
  readonly firstRecordOffset: number;
  readonly recordLength: number;
  readonly tableFlags: DbfTableFlags;
  readonly codePage: number;
  readonly fields: readonly DbfFieldDescriptor[];
}

export interface DbfFilePreview {
  readonly fileName: string;
  readonly header: DbfHeader;
  readonly fieldsNames: string[];
  /** Values as text; null where Visual FoxPro stored NULL. */
  readonly preview: ReadonlyArray<Readonly<Record<string, string | null>>>;
  readonly totalRecords: number;
  readonly encoding: string;
  /** From the code page mark, guessed from the text, or picked by the user. */
  readonly encodingSource: EncodingSource;
  /** Uploaded .fpt/.dbt that holds this table's memo contents. */
  readonly memoFile: string | null;
  /** Uploaded .cdx with the table's indexes. */
  readonly index: DbfIndexInfo | null;
}

export interface CdxTag {
  readonly name: string;
  readonly expression: string;
  readonly filter: string | null;
  readonly unique: boolean;
  readonly candidate: boolean;
  readonly descending: boolean;
}

export interface DbfIndexInfo {
  readonly fileName: string;
  readonly tags: readonly CdxTag[];
  readonly error: string | null;
}

export type EncodingSource = "codepage" | "detected" | "manual";

export type RelationshipConfidence = "certain" | "high" | "medium" | "low";

export interface AutoNameRelationship {
  readonly kind: "auto_name";
  readonly confidence: RelationshipConfidence;
  readonly sourceFile: FileName;
  readonly sourceField: string;
  readonly targetFile: FileName;
  readonly targetField: string;
  readonly matchedOn: "exact_name" | "normalized_name";
}

export interface AutoFkRelationship {
  readonly kind: "auto_fk";
  readonly confidence: RelationshipConfidence;
  readonly sourceFile: FileName;
  readonly sourceField: string;
  readonly targetFile: FileName;
  readonly targetField: string;
  readonly inferredFrom: string;
}

export interface ManualRelationship {
  readonly kind: "manual";
  readonly sourceFile: FileName;
  readonly sourceField: string;
  readonly targetFile: FileName;
  readonly targetField: string;
  readonly label?: string;
}

export type DbfRelationship =
  AutoNameRelationship | AutoFkRelationship | ManualRelationship;

export type RelationshipKind = DbfRelationship["kind"];

export type RelationshipOf<K extends RelationshipKind> = Extract<
  DbfRelationship,
  { kind: K }
>;

/** A relationship as the graph reports it: with its id and whether the user switched it off. */
export type GraphRelationship = DbfRelationship & {
  readonly id: string;
  /** Disabled links stay listed but are left out of the MySQL export. */
  readonly disabled: boolean;
};

export interface DbfRelationshipGraph {
  readonly relationships: readonly GraphRelationship[];
  readonly stats: {
    readonly autoName: number;
    readonly autoFk: number;
    readonly manual: number;
    readonly total: number;
    readonly disabled: number;
  };
}

export interface ParseMultipleResult {
  readonly sessionId: string;
  readonly files: readonly DbfFilePreview[];
  readonly graph: DbfRelationshipGraph;
}

/** One window of a table from GET /dbf/session/:id/file/:fileName/rows. */
export interface DbfRowsQuery {
  readonly offset: number;
  readonly limit: number;
  /** Text to look for; omitted shows every row. */
  readonly search?: string;
  /** Column to search in; omitted searches every text, number and date column. */
  readonly column?: string;
  readonly sort?: string;
  readonly dir?: "asc" | "desc";
  /** A first-letter bucket from `letters`: a letter, '0-9' or '#'. */
  readonly letter?: string;
  readonly letterColumn?: string;
  /** Alphabet order and letter case follow this language. */
  readonly locale?: string;
}

export interface DbfRowsResult {
  /** Rows matching search and letter. */
  readonly total: number;
  /** Live rows in the table. */
  readonly tableTotal: number;
  readonly offset: number;
  /** recno is FoxPro's RECNO(): deleted records keep their numbers. */
  readonly rows: ReadonlyArray<{
    readonly recno: number;
    readonly values: Readonly<Record<string, string | null>>;
  }>;
  readonly letters: ReadonlyArray<{
    readonly letter: string;
    readonly count: number;
  }> | null;
  readonly elapsedMs: number;
}

/** GET /dbf/privacy/running: jobs the server still runs, so a reloaded page can reattach. */
export interface RunningWork {
  readonly fileImports: ReadonlyArray<{
    readonly sessionId: string;
    readonly engine: string;
    readonly jobId: string;
  }>;
  readonly migrationJob: string | null;
}

/** POST /dbf/privacy/clear: what the server removed. */
export interface PrivacyClearResult {
  readonly sessions: number;
  readonly jobs: number;
  /** Which engine overwrote the files before deleting them. */
  readonly engine: "rust" | "node";
  readonly files: number;
  readonly bytes: number;
  /** Entries that could not be removed now; retried when the app exits. */
  readonly failed: number;
}

export interface AddManualRelationshipInput {
  readonly sessionId: string;
  readonly sourceFile: string;
  readonly sourceField: string;
  readonly targetFile: string;
  readonly targetField: string;
  readonly label?: string;
}

/** replace: drop and create; append: add rows to existing tables; sync: insert new, update changed rows by primary key. */
export type MysqlWriteMode = "replace" | "append" | "sync";

export interface MysqlExportOptions {
  /** Database to create and USE; empty → the dump targets the current database. */
  readonly database?: string;
  readonly includeData: boolean;
  readonly foreignKeys: boolean;
  readonly writeMode: MysqlWriteMode;
  /** sync only: delete MySQL rows that are no longer live in the DBF. */
  readonly syncDeletes: boolean;
  /** Records marked deleted go to <table>_deleted. */
  readonly keepDeleted: boolean;
  /** Create the indexes from the .CDX files. */
  readonly indexes: boolean;
  readonly emptyStringsAsNull: boolean;
  /**
   * A link whose child holds values missing from the parent (0 for "not set", rows whose parent was
   * deleted) is still created, those values written as NULL. Off: such a link is left out.
   */
  readonly orphansAsNull: boolean;
  /** The user's edits to the generated plan, keyed by DBF file name. */
  readonly overrides: MysqlPlanOverrides;
}

export interface MysqlColumnOverride {
  readonly exclude?: boolean;
  readonly name?: string;
  readonly type?: string;
}

export interface MysqlTableOverride {
  readonly exclude?: boolean;
  readonly name?: string;
  /** DBF field to use as primary key; null = no primary key; absent = chosen automatically. */
  readonly primaryKey?: string | null;
  /** Keyed by DBF field name. */
  readonly columns?: Readonly<Record<string, MysqlColumnOverride>>;
  /** .CDX tags not to create as MySQL indexes. */
  readonly excludedIndexes?: readonly string[];
}

export type MysqlPlanOverrides = Readonly<Record<string, MysqlTableOverride>>;

export type MysqlColumnKey = "PRI" | "UNI" | null;

export interface MysqlColumnPlan {
  readonly dbfField: string;
  readonly dbfType: DbfFieldTypeCode;
  readonly length: number;
  readonly decimals: number;
  readonly column: string;
  readonly mysqlType: string;
  readonly nullable: boolean;
  readonly key: MysqlColumnKey;
  readonly excluded: boolean;
  readonly typeOverridden: boolean;
  readonly note?: string;
}

export interface MysqlIndexPlan {
  readonly tag: string;
  readonly expression: string;
  readonly filter: string | null;
  readonly candidate: boolean;
  readonly unique: boolean;
  readonly name: string;
  readonly columns: readonly string[];
  readonly status: "create" | "primary" | "skip" | "excluded";
  readonly note?: string;
}

export interface MysqlTablePlan {
  readonly fileName: string;
  readonly table: string;
  readonly rowCount: number;
  readonly deletedRows: number;
  readonly deletedTable: string | null;
  readonly sync: "upsert" | "reload";
  readonly indexFile: string | null;
  readonly indexes: readonly MysqlIndexPlan[];
  readonly encoding: string;
  readonly memoFile: string | null;
  readonly excluded: boolean;
  readonly columns: readonly MysqlColumnPlan[];
  readonly skippedFields: readonly string[];
}

export interface MysqlForeignKeyPlan {
  readonly name: string;
  readonly childTable: string;
  readonly childColumn: string;
  readonly parentTable: string;
  readonly parentColumn: string;
  readonly source: RelationshipKind;
  readonly status: "create" | "skip";
  readonly reason?: string;
  /** Created although some child values are missing from the parent: they are written as NULL. */
  readonly orphans?: MysqlOrphans;
}

/** Child values with no parent row, set to NULL so the link can exist. */
export interface MysqlOrphans {
  /** Distinct values. */
  readonly values: number;
  /** Rows holding them. */
  readonly rows: number;
  readonly examples: readonly string[];
}

/** 'null': the value is lost (stored as NULL). 'fail': strict-mode MySQL rejects the row, the import stops. */
export type MysqlQualityEffect = "null" | "fail";

export interface MysqlQualityIssue {
  readonly fileName: string;
  readonly table: string;
  readonly dbfField: string;
  readonly column: string;
  readonly problem: string;
  readonly count: number;
  readonly examples: readonly string[];
  readonly effect: MysqlQualityEffect;
}

export interface MysqlExportPlan {
  readonly database: string | null;
  readonly tables: readonly MysqlTablePlan[];
  readonly foreignKeys: readonly MysqlForeignKeyPlan[];
  readonly quality: readonly MysqlQualityIssue[];
  readonly warnings: readonly string[];
}

export interface MysqlConnectionInput {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
}

export interface MysqlConnectionInfo {
  readonly serverVersion: string;
  readonly databases: readonly string[];
}

export interface MysqlSyncCounts {
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly deleted: number;
  readonly reloaded: boolean;
}

export interface MysqlImportResult {
  readonly database: string;
  readonly serverVersion: string;
  readonly durationMs: number;
  readonly writeMode: MysqlWriteMode;
  readonly syncDeletes: boolean;
  readonly tables: readonly {
    readonly fileName: string;
    readonly table: string;
    readonly role: "table" | "deleted";
    readonly expectedRows: number;
    readonly importedRows: number;
    readonly sync?: MysqlSyncCounts;
  }[];
  readonly foreignKeysCreated: number;
  readonly indexesCreated: number;
  readonly warnings: readonly string[];
}

export interface MysqlImportProgress {
  readonly phase: "tables" | "foreign_keys" | "verifying";
  /** 1-based position of the table being loaded; 0 before the first one. */
  readonly tableIndex: number;
  readonly tableCount: number;
  readonly table: string | null;
  readonly tableRowsDone: number;
  readonly tableRows: number;
  readonly rowsDone: number;
  readonly rowsTotal: number;
  readonly foreignKeysDone: number;
  readonly foreignKeysTotal: number;
  readonly elapsedMs: number;
}

export type MysqlImportState = "running" | "done" | "failed" | "cancelled";

/** A running or finished import; polled for progress. */
export interface MysqlImportStatus {
  readonly jobId: string;
  readonly state: MysqlImportState;
  readonly database: string;
  readonly progress: MysqlImportProgress;
  readonly result?: MysqlImportResult;
  readonly error?: string;
}

// ---------------------------------------------------------------- MongoDB

/** How a field's values are stored in BSON. */
export type BsonType =
  | "string"
  | "int"
  | "long"
  | "decimal"
  | "double"
  | "date"
  | "bool"
  | "binData";

export interface MongoFieldPlan {
  readonly dbfField: string;
  readonly dbfType: DbfFieldTypeCode;
  readonly length: number;
  readonly decimals: number;
  readonly field: string;
  readonly bsonType: BsonType;
  /** The value is also the document's _id (the table's primary key). */
  readonly isId: boolean;
  readonly excluded: boolean;
  readonly note?: string;
}

/** A .CDX tag (tag set) or a reference (tag null) as a MongoDB index. */
export interface MongoIndexPlan {
  readonly tag: string | null;
  readonly expression: string | null;
  readonly filter: string | null;
  readonly name: string;
  readonly keys: readonly string[];
  readonly unique: boolean;
  readonly status: "create" | "primary" | "skip" | "excluded";
  readonly note?: string;
}

export interface MongoCollectionPlan {
  readonly fileName: string;
  readonly collection: string;
  readonly rowCount: number;
  readonly deletedRows: number;
  readonly deletedCollection: string | null;
  readonly idField: string | null;
  readonly sync: "upsert" | "reload";
  readonly indexFile: string | null;
  readonly indexes: readonly MongoIndexPlan[];
  readonly encoding: string;
  readonly memoFile: string | null;
  readonly excluded: boolean;
  readonly fields: readonly MongoFieldPlan[];
  readonly skippedFields: readonly string[];
}

export interface MongoReferencePlan {
  readonly childCollection: string;
  readonly childField: string;
  readonly parentCollection: string;
  readonly parentField: string;
  readonly source: RelationshipKind;
  readonly status: "create" | "skip";
  readonly reason?: string;
  /** Created although some child values are missing from the parent: they are written as NULL. */
  readonly orphans?: MysqlOrphans;
}

export interface MongoExportPlan {
  readonly database: string | null;
  readonly collections: readonly MongoCollectionPlan[];
  readonly references: readonly MongoReferencePlan[];
  readonly quality: readonly MysqlQualityIssue[];
  readonly warnings: readonly string[];
}

export interface MongoConnectionInput {
  /** mongodb:// or mongodb+srv:// connection string. */
  readonly uri: string;
}

export type MongoConnectionInfo = MysqlConnectionInfo;

export interface MongoImportResult {
  readonly database: string;
  readonly serverVersion: string;
  readonly durationMs: number;
  readonly writeMode: MysqlWriteMode;
  readonly syncDeletes: boolean;
  readonly collections: readonly {
    readonly fileName: string;
    readonly collection: string;
    readonly role: "table" | "deleted";
    readonly expectedRows: number;
    readonly importedRows: number;
    readonly sync?: MysqlSyncCounts;
  }[];
  readonly indexesCreated: number;
  readonly warnings: readonly string[];
}

export interface MongoImportProgress {
  readonly phase: "collections" | "indexes" | "verifying";
  readonly collectionIndex: number;
  readonly collectionCount: number;
  readonly collection: string | null;
  readonly collectionRowsDone: number;
  readonly collectionRows: number;
  readonly rowsDone: number;
  readonly rowsTotal: number;
  readonly indexesDone: number;
  readonly indexesTotal: number;
  readonly elapsedMs: number;
}

export interface MongoImportStatus {
  readonly jobId: string;
  readonly state: MysqlImportState;
  readonly database: string;
  readonly progress: MongoImportProgress;
  readonly result?: MongoImportResult;
  readonly error?: string;
}

export type SqlDialect = "postgres" | "mssql" | "sqlite";
export interface SqlConnectionInput {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  /** SQLite: the desktop app's token for the chosen file; never a path. */
  file?: string;
  /** SQLite: the chosen file's name, for display only. */
  fileName?: string;
}
export interface SqlImportOptions {
  writeMode: "replace" | "append";
  includeData: boolean;
  foreignKeys: boolean;
  keepDeleted: boolean;
  indexes: boolean;
  emptyStringsAsNull: boolean;
  orphansAsNull: boolean;
}
export interface SqlImportPlan {
  dialect: SqlDialect;
  tables: {
    fileName: string;
    table: string;
    rowCount: number;
    columns: { name: string; type: string; key: string | null }[];
  }[];
  warnings: string[];
  quality: readonly MysqlQualityIssue[];
}

export interface NativeDiagnostic {
  host: string;
  port: number;
  status:
    | "reachable"
    | "refused"
    | "timeout"
    | "unreachable"
    | "dnsError"
    | "dnsTimeout";
  elapsedMs: number;
  resolvedAddresses: string[];
}

export interface NativeSchema {
  engine: "mysql" | "mongo" | "postgres" | "mssql";
  database: string;
  elapsedMs: number;
  truncated: boolean;
  objects: {
    schema: string;
    name: string;
    kind: "table" | "view" | "collection";
    columns: {
      name: string;
      dataType: string;
      nullable: boolean;
      ordinal: number;
    }[];
  }[];
}

export interface RedisOptions {
  prefix: string;
  writeMode: "new" | "update";
  keepDeleted: boolean;
  ttlSeconds: number;
}
export interface RedisPlan {
  prefix: string;
  tables: {
    fileName: string;
    table: string;
    deletedTable: string | null;
    rowCount: number;
    deletedRows: number;
    keyMode: "primary" | "record";
    columns: { name: string; kind: string }[];
  }[];
  warnings: string[];
  quality: readonly MysqlQualityIssue[];
}
export interface RedisImportStatus {
  jobId: string;
  database: string;
  state: "running" | "done" | "failed" | "cancelled";
  progress: {
    phase: string;
    table: string | null;
    tableIndex: number;
    tableCount: number;
    tableRowsDone: number;
    rowsDone: number;
    rowsTotal: number;
    elapsedMs: number;
  };
  result?: {
    tables: {
      fileName: string;
      table: string;
      expectedRows: number;
      importedRows: number;
      skippedRows: number;
    }[];
    warnings: string[];
    durationMs: number;
  };
  error?: string;
}
