import { DumpImportError, mysqlDumpCommands, type RestoreStatement } from "./sqlDump";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function identifier(name: string) {
  if (encoder.encode(name).length > 63) throw new Error("A MySQL identifier is too long for the local PostgreSQL engine.");
  return '"' + name.replaceAll('"', '""') + '"';
}

function typeFor(source: string): string {
  const base = source.match(/^[a-z]+/i)?.[0].toLowerCase();
  switch (base) {
    case "bool": case "boolean": case "tinyint": case "smallint": case "mediumint": case "int": case "integer": case "bigint": case "year":
      return /\bunsigned\b/i.test(source) && base === "bigint" ? "numeric" : "bigint";
    case "serial": case "decimal": case "numeric": case "dec": case "fixed": return "numeric";
    case "float": case "double": case "real": return "double precision";
    case "bit": case "binary": case "varbinary": case "tinyblob": case "blob": case "mediumblob": case "longblob": return "bytea";
    case "char": case "varchar": case "nchar": case "nvarchar": case "tinytext": case "text": case "mediumtext": case "longtext":
    case "enum": case "set": case "date": case "time": case "datetime": case "timestamp": case "json": return "text";
    default: throw new Error("Unsupported MySQL column type: " + source.slice(0, 100));
  }
}

const escapes: Readonly<Record<string, string>> = {
  "0": "\0", b: "\b", n: "\n", r: "\r", t: "\t", Z: "\x1a", "%": "\\%", "_": "\\_",
};
const copyEscapes: Readonly<Record<string, string>> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };

function hexBytes(value: string) {
  const hex = value.length % 2 ? "0" + value : value;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function* copyRows(values: string, types: string[], backslashStrings: boolean, ansiQuotes: boolean): Generator<string> {
  const pattern = /\s*(?:(_binary\s*)?(?:0x([\da-f]+)|x'([\da-f]*)'|b'([01]+)'|(['"]))|(NULL)|([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?))/iy;
  const punctuation = /\s*([(),])\s*/y;
  const singleQuote = backslashStrings ? /['\\]/g : /'/g;
  const doubleQuote = backslashStrings ? /["\\]/g : /"/g;
  let at = 0;
  const consume = (character: string) => {
    punctuation.lastIndex = at;
    if (punctuation.exec(values)?.[1] !== character) throw new Error("Expected complete literal values for every MySQL column.");
    at = punctuation.lastIndex;
  };
  const readString = (quote: string) => {
    if (quote === '"' && ansiQuotes) throw new Error("Use single quotes for MySQL string values in ANSI_QUOTES mode.");
    const special = quote === "'" ? singleQuote : doubleQuote;
    special.lastIndex = at;
    let text = "";
    let match: RegExpExecArray | null;
    while ((match = special.exec(values))) {
      text += values.slice(at, match.index);
      at = special.lastIndex;
      if (match[0] === quote && values[at] !== quote) return text;
      const next = values[at++];
      text += match[0] === quote ? quote : escapes[next] ?? next;
      special.lastIndex = at;
    }
    throw new Error("The MySQL dump contains an incomplete string value.");
  };
  let block = "";
  for (;;) {
    consume("(");
    const fields = types.map((type, index) => {
      if (index) consume(",");
      pattern.lastIndex = at;
      const match = pattern.exec(values);
      if (!match) throw new Error("Expected MySQL literal values. Export with INSERT INTO ... VALUES and --hex-blob.");
      at = pattern.lastIndex;
      const [, binary, hex, quotedHex, bits, quote, nil, number] = match;
      if (nil) return "\\N";
      const quoted = quote ? readString(quote) : undefined;
      const bytes = hex ?? quotedHex ?? (bits ? BigInt("0b" + bits).toString(16) : undefined);
      let text: string;
      if (type === "bytea") {
        if (bytes === undefined && quoted === undefined) throw new Error("Export MySQL binary fields with --hex-blob.");
        const encoded = bytes === undefined
          ? Array.from(encoder.encode(quoted), byte => byte.toString(16).padStart(2, "0")).join("")
          : bytes.length % 2 ? "0" + bytes : bytes;
        text = "\\x" + encoded;
      } else {
        if ((bytes !== undefined || binary) && type !== "text") throw new Error("A MySQL numeric value uses an unsupported literal format.");
        text = bytes === undefined ? quoted ?? number : decoder.decode(hexBytes(bytes));
      }
      if (text.includes("\0")) throw new Error("A MySQL text value contains a zero byte. PostgreSQL text cannot hold that value.");
      return text.replace(/[\\\n\r\t]/g, character => copyEscapes[character]);
    });
    consume(")");
    block += fields.join("\t") + "\n";
    if (block.length >= 512 * 1024) { yield block; block = ""; }
    if (at === values.length) break;
    consume(",");
  }
  if (block) yield block;
}

export function* mysqlRestoreStatements(sql: string): Generator<RestoreStatement> {
  const tables = new Map<string, Map<string, string>>();
  for (const command of mysqlDumpCommands(sql)) {
    const { at } = command;
    try {
      if (command.type === "transaction") {
        yield { at, sql: command.sql };
        continue;
      }
      if ("namespace" in command) {
        const schema = identifier(command.namespace);
        yield { at, sql: `CREATE SCHEMA IF NOT EXISTS ${schema}` };
        if (command.type === "use") yield { at, sql: `SET search_path TO ${schema}, public` };
        continue;
      }
      const path = command.type === "table" ? command.table.path : command.path;
      if (path.length !== 2) throw new Error("Expected a MySQL table name with at most one database qualifier.");
      const qualified = path.map(identifier).join(".");
      if (command.type === "drop") {
        tables.delete(qualified);
        yield { at, sql: `DROP TABLE IF EXISTS ${qualified}` };
      } else if (command.type === "table") {
        const columns = new Map(command.table.columns.map(column => [identifier(column.name), typeFor(column.type)]));
        if (columns.size !== command.table.columns.length || !columns.size) throw new Error("Expected distinct MySQL column names.");
        tables.set(qualified, columns);
        const definitions = Array.from(columns, ([name, type]) => `${name} ${type}`).join(", ");
        yield { at, sql: `CREATE SCHEMA IF NOT EXISTS ${identifier(path[0])}` };
        yield { at, sql: `CREATE TABLE ${qualified} (${definitions})` };
      } else {
        const columns = tables.get(qualified);
        if (!columns) throw new Error("The MySQL dump must define a table before inserting its rows.");
        const names = command.columns.length ? command.columns.map(identifier) : [...columns.keys()];
        if (new Set(names).size !== columns.size || names.length !== columns.size || !names.every(name => columns.has(name))) {
          throw new Error("Export a value for each MySQL column in every row.");
        }
        const types = names.map(name => columns.get(name)!);
        for (const data of copyRows(command.values, types, command.backslashStrings, command.ansiQuotes)) {
          yield { at, sql: `COPY ${qualified} (${names.join(", ")}) FROM '/dev/blob'`, data };
        }
      }
    } catch (error) {
      throw new DumpImportError(sql.slice(0, at).split("\n").length, error);
    }
  }
}
