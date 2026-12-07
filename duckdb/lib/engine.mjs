/**
 * Runs one query request in a fresh in-memory DuckDB database.
 *
 * The database is sandboxed before anything of the request runs: it may read only the allowed directories
 * (`allowed_directories` with `enable_external_access = false`), the configuration is locked so SQL cannot
 * change that, and extensions are never installed or loaded. Each SQL text may start with CREATE statements
 * (macros, views, tables in memory) and ends with one SELECT; any other statement (COPY, ATTACH, INSERT,
 * SET, PRAGMA, LOAD, ...) is refused, so a query never writes a file. The database lives only for the call.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DuckDBInstance, StatementType } from "@duckdb/node-api";
import { fromDuckDbError, invalidInput, permissionDenied, stopped } from "./errors.mjs";
import { splitStatements } from "./sql-text.mjs";
import { createTables, quoteIdentifier } from "./tables.mjs";
import { collectRows } from "./values.mjs";

const SETUP_STATEMENT_TYPES = new Set([StatementType.CREATE, StatementType.CREATE_FUNC]);

/**
 * Runs the tables, named queries and final query of one request.
 *
 * @param request - `{tables, params, queries: [{name, sql, where}], final: {sql, where} | null, maxRows}` (object)
 * @param options - `{settings, allowedDirectories, signal, timeoutMs}` (object)
 * @returns `{tables, results, final}`: the created tables, each named query's result and the final result or null (object)
 * @throws PluginError kinds `invalid_input`, `permission_denied`, `not_found`, `timeout`, `cancelled`
 */
export async function runQueryRequest(request, { settings, allowedDirectories, signal, timeoutMs }) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "graphrt-duckdb-"));
  let instance;
  try {
    instance = await DuckDBInstance.create(":memory:", {
      threads: String(settings.threads),
      memory_limit: `${settings.maxMemoryMb}MB`,
      temp_directory: temporaryDirectory,
      autoinstall_known_extensions: "false",
      autoload_known_extensions: "false",
    });
  } catch (caughtError) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw caughtError;
  }
  const connection = await instance.connect();
  const stop = { reason: null };
  const interrupt = (reason) => {
    stop.reason ??= reason;
    connection.interrupt();
  };
  const timer = setTimeout(() => interrupt("timeout"), timeoutMs);
  const onAbort = () => interrupt("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) throw stopped("The query was cancelled", "cancelled");
    await sandbox(connection, [...allowedDirectories, temporaryDirectory]);
    const tables = await createTables(connection, request.tables, allowedDirectories).catch((caughtError) => {
      throw fromDuckDbError(caughtError, "tables");
    });
    const budget = { remainingBytes: settings.maxResultBytes };
    const limits = { maxRows: request.maxRows, budget };
    const results = {};
    for (const query of request.queries) {
      results[query.name] = await runSqlText(connection, query, request.params, limits);
    }
    const final = request.final ? await runSqlText(connection, { ...request.final, name: null }, request.params, limits) : null;
    return { tables, results, final };
  } catch (caughtError) {
    if (stop.reason === "timeout") throw stopped(`The query took longer than ${timeoutMs} ms and was stopped (DUCKDB_TIMEOUT_MS)`, "timeout");
    if (stop.reason === "cancelled") throw stopped("The query was cancelled", "cancelled");
    throw caughtError;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    connection.closeSync();
    instance.closeSync();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function sandbox(connection, directories) {
  const list = directories.map((directory) => `'${(directory.endsWith(sep) ? directory : directory + sep).replaceAll("'", "''")}'`).join(", ");
  await connection.run(`SET allowed_directories = [${list}]`);
  await connection.run("SET enable_external_access = false");
  await connection.run("SET lock_configuration = true");
}

/**
 * Runs one SQL text: its CREATE statements, then its last statement, a SELECT.
 *
 * @param connection - DuckDB connection (DuckDBConnection)
 * @param query - `{name, sql, where}`; a named query's result is also kept as a table of that name (object)
 * @param params - Named parameter values for `$name` placeholders (object)
 * @param limits - `{maxRows, budget}` (object)
 * @returns `{rows, row, value, columns, row_count, truncated, truncated_reason}`, or null for a text of CREATE statements only (object | null)
 */
async function runSqlText(connection, { name, sql, where }, params, limits) {
  const statements = splitStatements(sql);
  if (statements.length === 0) throw invalidInput(`${where} has no SQL statement`);
  try {
    for (const [index, text] of statements.entries()) {
      const prepared = await connection.prepare(text);
      const type = prepared.statementType;
      const isLast = index === statements.length - 1;
      if (SETUP_STATEMENT_TYPES.has(type)) {
        bindParams(prepared, params, where);
        await prepared.run();
        if (isLast) return null;
        continue;
      }
      if (!isLast || type !== StatementType.SELECT) {
        throw permissionDenied(`${where}: statement ${index + 1} is not allowed. A SQL text holds CREATE statements (macros, views, tables) followed by one SELECT; files are never written`);
      }
      return name ? await keepAndRead(connection, name, text, params, where, limits) : await read(prepared, params, where, limits);
    }
    return null;
  } catch (caughtError) {
    throw fromDuckDbError(caughtError, where);
  }
}

async function keepAndRead(connection, name, selectText, params, where, limits) {
  const create = await connection.prepare(`CREATE OR REPLACE TEMP TABLE ${quoteIdentifier(name)} AS ${selectText}`);
  bindParams(create, params, where);
  await create.run();
  const reader = await connection.streamAndReadUntil(`SELECT * FROM ${quoteIdentifier(name)}`, limits.maxRows + 1);
  return shape(collectRows(reader, limits));
}

async function read(prepared, params, where, limits) {
  bindParams(prepared, params, where);
  const reader = await prepared.streamAndReadUntil(limits.maxRows + 1);
  return shape(collectRows(reader, limits));
}

function shape(collected) {
  const row = collected.rows[0] ?? null;
  const firstColumn = collected.columns[0]?.name;
  return { rows: collected.rows, row, value: row && firstColumn !== undefined ? row[firstColumn] ?? null : null, ...withoutRows(collected) };
}

function withoutRows({ columns, row_count, truncated, truncated_reason }) {
  return { columns, row_count, truncated, truncated_reason };
}

/**
 * Binds the `$name` placeholders a statement uses.
 *
 * @param prepared - Prepared statement (DuckDBPreparedStatement)
 * @param params - Values by name (object)
 * @param where - For messages (string)
 * @throws PluginError kind `invalid_input` - For a placeholder with no value, or a positional placeholder
 */
export function bindParams(prepared, params, where) {
  const count = prepared.parameterCount;
  if (count === 0) return;
  const values = {};
  for (let index = 1; index <= count; index += 1) {
    const parameterName = prepared.parameterName(index);
    if (/^\d+$/.test(parameterName)) throw invalidInput(`${where}: use named placeholders ($month), not ? or $1`);
    if (!Object.hasOwn(params, parameterName)) throw invalidInput(`${where}: the SQL uses $${parameterName} but \`params\` has no \`${parameterName}\``);
    values[parameterName] = params[parameterName];
  }
  prepared.bind(values);
}
