/**
 * The tables a query reads: views over files (CSV, TSV, Parquet, JSON) and tables of rows passed in the
 * node config (the rows of `excel-csv.read`, a sheet, an API). Columns with personal data can be hashed
 * (`hash_columns`: a one-way MD5, still countable and joinable) or left out (`drop_columns`), so the SQL
 * never sees the raw values. `keep_columns` is the allowlist form: only the columns it names reach the SQL,
 * so a file with many columns (a Parquet export) is read for what a query needs and nothing else.
 */
import { invalidInput } from "./errors.mjs";
import { resolveDataPath } from "./files.mjs";

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const MAX_INLINE_COLUMNS = 2000;
/** Added to a table of rows: the 1-based position of each row in the list (the sheet row for `excel-csv.read` with `header_row: 0`). */
export const ROW_NUMBER_COLUMN = "row_number";
/** The column of rows that are single values (texts, numbers): `["a", "b"]` is a table with one column `value`. */
export const SCALAR_COLUMN = "value";
const FORMAT_OF_EXTENSION = { csv: "csv", tsv: "csv", txt: "csv", parquet: "parquet", json: "json", jsonl: "ndjson", ndjson: "ndjson" };

/**
 * Checks a table or query name.
 *
 * @param name - The name (string)
 * @param what - For the message, e.g. "table" (string)
 * @returns The name (string)
 * @throws PluginError kind `invalid_input` - When it is not a plain SQL name
 */
export function checkName(name, what) {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw invalidInput(`${what} name ${JSON.stringify(name)} must start with a letter or _ and hold only letters, digits and _ (at most 63)`);
  }
  return name;
}

/**
 * Quotes an identifier for SQL.
 *
 * @param name - Identifier (string)
 * @returns `"name"` with inner quotes doubled (string)
 */
export function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function quoteString(text) {
  return `'${String(text).replaceAll("'", "''")}'`;
}

/**
 * Creates every table of the `tables` config on a connection.
 *
 * @param connection - DuckDB connection (DuckDBConnection)
 * @param tables - `{name: path | {path, format?, delimiter?, header?, optional?, columns?, keep_columns?, hash_columns?, drop_columns?} | {rows, keep_columns?, hash_columns?, drop_columns?}}` (object)
 * @param allowedDirectories - Real allowed directories (string[])
 * @returns `[{name, source}]` where source is "file", "rows" or "missing" (an optional file that is not there) (object[])
 * @throws PluginError kinds `invalid_input`, `not_found`
 */
export async function createTables(connection, tables, allowedDirectories) {
  const created = [];
  for (const [name, rawSpec] of Object.entries(tables ?? {})) {
    checkName(name, "Table");
    const spec = typeof rawSpec === "string" ? { path: rawSpec } : rawSpec;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw invalidInput(`\`tables.${name}\` must be a file path or an object with \`path\` or \`rows\``);
    if ((spec.path === undefined) === (spec.rows === undefined)) throw invalidInput(`\`tables.${name}\` needs exactly one of \`path\` and \`rows\``);
    for (const key of ["header", "optional"]) {
      if (spec[key] !== undefined && typeof spec[key] !== "boolean") throw invalidInput(`\`tables.${name}.${key}\` must be true or false, got ${JSON.stringify(spec[key])}`);
    }
    const columns = {
      hash: listOfNames(spec.hash_columns, `tables.${name}.hash_columns`),
      drop: listOfNames(spec.drop_columns, `tables.${name}.drop_columns`),
      keep: listOfNames(spec.keep_columns, `tables.${name}.keep_columns`),
    };
    checkKeptColumns(name, columns);
    if (spec.path !== undefined) {
      const path = await resolveOptionalPath(connection, spec, allowedDirectories, name);
      if (path === null) {
        await createEmptyTable(connection, name, spec.columns);
        created.push({ name, source: "missing" });
        continue;
      }
      await connection.run(`CREATE VIEW ${quoteIdentifier(name)} AS ${selectWithPrivacy(readExpression(path, spec, name), columns)}`);
      created.push({ name, source: "file" });
    } else {
      const inputTable = `_rows_${name}`;
      await createRowsTable(connection, inputTable, spec.rows, name);
      await connection.run(`CREATE VIEW ${quoteIdentifier(name)} AS ${selectWithPrivacy(quoteIdentifier(inputTable), columns)}`);
      created.push({ name, source: "rows" });
    }
  }
  return created;
}

// An optional file that is missing (or a glob that matches nothing) is null; a required one fails as usual.
async function resolveOptionalPath(connection, spec, allowedDirectories, name) {
  const parameterName = `\`tables.${name}.path\``;
  if (spec.optional !== true) return resolveDataPath(spec.path, allowedDirectories, parameterName);
  const columns = spec.columns;
  if (!Array.isArray(columns) || columns.length === 0 || !columns.every((column) => typeof column === "string" && column.trim() !== "")) {
    throw invalidInput(`\`tables.${name}\`: an optional file needs \`columns\`, the columns of its empty table when the file is missing`);
  }
  let path;
  try {
    path = await resolveDataPath(spec.path, allowedDirectories, parameterName);
  } catch (caughtError) {
    if (caughtError?.kind === "not_found") return null;
    throw caughtError;
  }
  if (!/[*?[{]/.test(path)) return path;
  const reader = await connection.runAndReadAll(`SELECT count(*) AS files FROM glob(${quoteString(path)})`);
  return Number(reader.getRowObjects()[0].files) > 0 ? path : null;
}

async function createEmptyTable(connection, name, columns) {
  await connection.run(`CREATE TABLE ${quoteIdentifier(name)} (${columns.map((column) => `${quoteIdentifier(column)} VARCHAR`).join(", ")})`);
}

function listOfNames(value, parameterName) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim() !== "")) {
    throw invalidInput(`\`${parameterName}\` must be a list of column names`);
  }
  return value;
}

// A kept column is neither dropped nor missing from the list when it is hashed: a hash of a column the SQL cannot see is a slip.
function checkKeptColumns(name, { hash, drop, keep }) {
  if (keep.length === 0) return;
  const dropped = keep.filter((column) => drop.includes(column));
  if (dropped.length > 0) throw invalidInput(`\`tables.${name}\`: ${dropped.join(", ")} is in both \`keep_columns\` and \`drop_columns\``);
  const unseen = hash.filter((column) => !keep.includes(column));
  if (unseen.length > 0) throw invalidInput(`\`tables.${name}.hash_columns\` names ${unseen.join(", ")}, which \`keep_columns\` does not keep`);
}

function selectWithPrivacy(source, { hash, drop, keep }) {
  if (keep.length > 0) {
    const kept = keep.map((column) => (hash.includes(column) ? `md5(CAST(${quoteIdentifier(column)} AS VARCHAR)) AS ${quoteIdentifier(column)}` : quoteIdentifier(column)));
    return `SELECT ${kept.join(", ")} FROM ${source}`;
  }
  const exclude = drop.length > 0 ? ` EXCLUDE (${drop.map(quoteIdentifier).join(", ")})` : "";
  const replace = hash.length > 0 ? ` REPLACE (${hash.map((column) => `md5(CAST(${quoteIdentifier(column)} AS VARCHAR)) AS ${quoteIdentifier(column)}`).join(", ")})` : "";
  return `SELECT *${exclude}${replace} FROM ${source}`;
}

function readExpression(path, spec, name) {
  const format = spec.format ?? formatOfPath(path, name);
  const location = quoteString(path);
  // The files themselves, not their content: one row per file (a glob lists several).
  if (format === "files") return `(SELECT file AS path, parse_filename(file) AS name FROM glob(${location}))`;
  if (format === "parquet") return `read_parquet(${location})`;
  if (format === "json") return `read_json_auto(${location})`;
  if (format === "ndjson") return `read_json_auto(${location}, format = 'newline_delimited')`;
  if (format !== "csv") throw invalidInput(`\`tables.${name}.format\` must be csv, parquet, json, ndjson or files`);
  const options = ["header = " + (spec.header === false ? "false" : "true"), "auto_detect = true", "sample_size = -1"];
  if (spec.delimiter !== undefined) {
    if (typeof spec.delimiter !== "string" || spec.delimiter.length !== 1) throw invalidInput(`\`tables.${name}.delimiter\` must be one character`);
    options.push(`delim = ${quoteString(spec.delimiter)}`);
  } else if (/\.tsv(\.gz)?$/i.test(path)) {
    options.push("delim = '\\t'");
  }
  return `read_csv(${location}, ${options.join(", ")})`;
}

function formatOfPath(path, name) {
  const match = /\.([A-Za-z0-9]+)(?:\.(?:gz|zst))?$/.exec(path);
  const format = match ? FORMAT_OF_EXTENSION[match[1].toLowerCase()] : undefined;
  if (!format) throw invalidInput(`\`tables.${name}\`: cannot tell the format of ${JSON.stringify(path)}; set \`format\` (csv, parquet, json or ndjson)`);
  return format;
}

/**
 * Infers column names and types of rows passed in the config.
 *
 * @param rows - Objects (keys become columns, in first-seen order) or arrays (columns column_1, column_2, ...) (unknown[])
 * @param name - Table name, for messages (string)
 * @returns `[{name, type}]` with type BOOLEAN, DOUBLE or VARCHAR (object[])
 * @throws PluginError kind `invalid_input` - When rows is not a list of objects or arrays
 */
export function inferColumns(rows, name) {
  if (!Array.isArray(rows)) throw invalidInput(`\`tables.${name}.rows\` must be a list`);
  const names = [];
  const seen = new Set();
  const addName = (columnName) => {
    if (!seen.has(columnName)) {
      seen.add(columnName);
      names.push(columnName);
    }
  };
  for (const [index, row] of rows.entries()) {
    if (Array.isArray(row)) {
      for (let column = 1; column <= row.length; column += 1) addName(`column_${column}`);
    } else if (row && typeof row === "object") {
      for (const key of Object.keys(row)) addName(key);
    } else if (row === null || ["string", "number", "boolean"].includes(typeof row)) {
      addName(SCALAR_COLUMN);
    } else {
      throw invalidInput(`\`tables.${name}.rows[${index}]\` must be an object, an array or a single value`);
    }
    if (names.length > MAX_INLINE_COLUMNS) throw invalidInput(`\`tables.${name}.rows\` has more than ${MAX_INLINE_COLUMNS} columns`);
  }
  if (names.includes(ROW_NUMBER_COLUMN)) throw invalidInput(`\`tables.${name}.rows\`: the column name \`${ROW_NUMBER_COLUMN}\` is added by the plugin; rename that column`);
  return names.map((columnName, position) => ({ name: columnName, type: inferType(rows, columnName, position) }));
}

function cellOf(row, columnName, position) {
  if (row === null || typeof row !== "object") return columnName === SCALAR_COLUMN ? row : null;
  const value = Array.isArray(row) ? row[position] : row[columnName];
  return value === undefined ? null : value;
}

// A column is BOOLEAN or DOUBLE only when every value that is not null is one; anything mixed is text,
// where numbers keep their shortest exact form, so TRY_CAST(x AS DOUBLE) gives the same number back.
function inferType(rows, columnName, position) {
  let allBooleans = true;
  let allNumbers = true;
  let anyValue = false;
  for (const row of rows) {
    const value = cellOf(row, columnName, position);
    if (value === null) continue;
    anyValue = true;
    if (typeof value !== "boolean") allBooleans = false;
    if (typeof value !== "number" || !Number.isFinite(value)) allNumbers = false;
    if (!allBooleans && !allNumbers) return "VARCHAR";
  }
  if (!anyValue) return "VARCHAR";
  return allBooleans ? "BOOLEAN" : allNumbers ? "DOUBLE" : "VARCHAR";
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

async function createRowsTable(connection, tableName, rows, name) {
  const columns = inferColumns(rows, name);
  const definitions = [...columns.map((column) => `${quoteIdentifier(column.name)} ${column.type}`), `${quoteIdentifier(ROW_NUMBER_COLUMN)} INTEGER`];
  await connection.run(`CREATE TABLE ${quoteIdentifier(tableName)} (${definitions.join(", ")})`);
  const appender = await connection.createAppender(tableName);
  try {
    for (const [index, row] of rows.entries()) {
      for (const [position, column] of columns.entries()) {
        const value = cellOf(row, column.name, position);
        if (value === null) appender.appendNull();
        else if (column.type === "BOOLEAN") appender.appendBoolean(value);
        else if (column.type === "DOUBLE") appender.appendDouble(value);
        else appender.appendVarchar(textOf(value));
      }
      appender.appendInteger(index + 1);
      appender.endRow();
    }
  } finally {
    appender.closeSync();
  }
}
