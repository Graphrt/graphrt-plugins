/**
 * The `query` operation: SQL over local files and rows, run by DuckDB in a fresh sandboxed database.
 */
import { invalidInput } from "../lib/errors.mjs";
import { readSqlFile } from "../lib/files.mjs";
import { checkName } from "../lib/tables.mjs";

export const DEFAULT_MAX_ROWS = 1000;
export const MAX_ROWS_LIMIT = 100000;
const MAX_QUERIES = 100;
const MAX_INLINE_SQL_LENGTH = 200000;

const PRIVACY_PROPERTIES = {
  keep_columns: { type: "array", items: { type: "string" }, description: "Only these columns reach the SQL (an allowlist, the other columns of the file are never read into a query): list the columns the queries use, for a Parquet export or any file with many columns, so personal data in the others is never seen" },
  hash_columns: { type: "array", items: { type: "string" }, description: "Columns with personal data (email, phone, order id) the SQL sees only as a one-way MD5 hash: still countable and joinable, never readable" },
  drop_columns: { type: "array", items: { type: "string" }, description: "Columns left out of the table, so the SQL cannot read them" },
};
const TABLE_SCHEMA = {
  anyOf: [
    { type: "string", description: "Path of a .csv, .tsv, .parquet, .json or .ndjson file (a glob such as data/sales-*.parquet reads several)" },
    {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the file (or a glob); relative paths start at the first allowed directory" },
        format: { type: "string", enum: ["csv", "parquet", "json", "ndjson", "files"], description: "File format (default: from the extension). `files` lists the files themselves (columns path, name), e.g. the decks of a folder" },
        delimiter: { type: "string", description: "CSV delimiter (default: detected)" },
        header: { type: "boolean", description: "Whether a CSV file has a header row (default true)" },
        optional: { type: "boolean", description: "The file may be missing (an export that is not there yet): the table is then empty, with `columns`" },
        columns: { type: "array", items: { type: "string" }, description: "With `optional`: the columns (text) of the empty table used when the file is missing" },
        ...PRIVACY_PROPERTIES,
      },
      required: ["path"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        rows: { type: "array", description: "Rows from an earlier node (e.g. the rows of excel-csv.read): objects, arrays whose columns become column_1, column_2, ..., or single values (a column `value`, e.g. JSON texts to read with `value::JSON`). A row_number column (1-based position) is added" },
        ...PRIVACY_PROPERTIES,
      },
      required: ["rows"],
      additionalProperties: false,
    },
  ],
};
const SQL_PROPERTIES = {
  sql: { type: "string", description: "SQL text: optional CREATE statements (macros, views), then one SELECT. Values go in `params` as $name placeholders" },
  file: { type: "string", description: "A .sql file holding the SQL text instead of `sql`; relative paths start at the first allowed directory" },
};

const queryOperation = {
  name: "query",
  title: "Query files with SQL",
  description: "Runs SQL (DuckDB) over local CSV, TSV, Parquet and JSON files and over rows from earlier nodes. Named queries run in order and each result is a table for the next ones. Read only: nothing is written",
  nodeOnly: true,
  parameters: {
    type: "object",
    properties: {
      tables: { type: "object", additionalProperties: TABLE_SCHEMA, description: "Tables by name: a file path, `{path, ...}` or `{rows}` (rows from an earlier node)" },
      params: { type: "object", additionalProperties: { type: ["string", "number", "boolean", "null"] }, description: "Values for $name placeholders in the SQL, e.g. {month: \"2026-10\"}" },
      queries: {
        type: "array",
        maxItems: MAX_QUERIES,
        items: {
          type: "object",
          properties: { name: { type: "string", description: "Result name, and the table name later queries read it by" }, ...SQL_PROPERTIES },
          required: ["name"],
          additionalProperties: false,
        },
        description: "Named queries, run in order: `data.results.<name>` holds each result, and later queries read it as a table",
      },
      ...SQL_PROPERTIES,
      max_rows: { type: "integer", minimum: 1, maximum: MAX_ROWS_LIMIT, default: DEFAULT_MAX_ROWS, description: `Most rows kept per result (default ${DEFAULT_MAX_ROWS}); \`truncated\` says when more existed` },
    },
  },
  run: async ({ client, args, signal, workflowDir }) => {
    const allowedDirectories = await client.resolveAllowedDirectories(workflowDir);
    const queries = [];
    const names = new Set();
    for (const [index, query] of (args.queries ?? []).entries()) {
      const where = `query \`${checkName(query.name, "Query")}\``;
      if (names.has(query.name)) throw invalidInput(`Two queries are named \`${query.name}\``);
      if (Object.hasOwn(args.tables ?? {}, query.name)) throw invalidInput(`Query \`${query.name}\` has the name of a table`);
      names.add(query.name);
      queries.push({ name: query.name, sql: await sqlTextOf(query, `queries[${index}]`, allowedDirectories), where });
    }
    for (const [paramName, value] of Object.entries(args.params ?? {})) {
      if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
        throw invalidInput(`\`params.${paramName}\` must be a text, a number, true/false or null, not ${Array.isArray(value) ? "a list" : typeof value}`);
      }
    }
    const hasFinal = args.sql !== undefined || args.file !== undefined;
    if (!hasFinal && queries.length === 0) throw invalidInput("Give `sql` (or `file`), or `queries`");
    const final = hasFinal ? { sql: await sqlTextOf(args, "", allowedDirectories), where: "the query" } : null;
    const outcome = await client.runQuery(
      { tables: args.tables ?? {}, params: args.params ?? {}, queries, final, maxRows: args.max_rows ?? DEFAULT_MAX_ROWS },
      { allowedDirectories, signal },
    );
    const data = { tables: outcome.tables.map((table) => table.name) };
    if (queries.length > 0) data.results = outcome.results;
    if (outcome.final) Object.assign(data, outcome.final);
    return { data };
  },
};

async function sqlTextOf(spec, prefix, allowedDirectories) {
  const at = (key) => (prefix ? `\`${prefix}.${key}\`` : `\`${key}\``);
  if ((spec.sql === undefined) === (spec.file === undefined)) throw invalidInput(`${prefix ? `\`${prefix}\`` : "The node"} needs exactly one of \`sql\` and \`file\``);
  if (spec.file !== undefined) return readSqlFile(spec.file, allowedDirectories, at("file"));
  if (spec.sql.length > MAX_INLINE_SQL_LENGTH) throw invalidInput(`${at("sql")} must be at most ${MAX_INLINE_SQL_LENGTH} characters`);
  if (spec.sql.includes("\0")) throw invalidInput(`${at("sql")} must not contain NUL characters`);
  return spec.sql;
}

export const queryOperations = [queryOperation];
