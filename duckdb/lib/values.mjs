/**
 * DuckDB values to JSON: numbers stay numbers (DECIMAL too, and integers up to 2^53; larger ones become
 * strings), dates and times are ISO texts, lists are arrays, structs objects and JSON values (`to_json`,
 * `json_object`) JSON, so a query can build nested JSON (`SELECT {'total': sum(x), 'rows': list(...)}`).
 */
import { DuckDBTypeId, JsonDuckDBValueConverter } from "@duckdb/node-api";

const INTEGER_TYPES = new Set([DuckDBTypeId.BIGINT, DuckDBTypeId.UBIGINT, DuckDBTypeId.HUGEINT, DuckDBTypeId.UHUGEINT]);

/**
 * Converts one DuckDB value to JSON (a DuckDBValueConverter).
 *
 * @param value - The DuckDB value (DuckDBValue)
 * @param type - Its type (DuckDBType)
 * @param converter - The converter nested values go through (function)
 * @returns JSON value (unknown)
 */
export function toJsonValue(value, type, converter) {
  if (value === null || value === undefined) return null;
  if (INTEGER_TYPES.has(type.typeId)) {
    const big = typeof value === "bigint" ? value : BigInt(value);
    return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(big) : big.toString();
  }
  if (type.typeId === DuckDBTypeId.DECIMAL) return value.toDouble();
  if (type.typeId === DuckDBTypeId.VARCHAR && type.alias === "JSON") return parseJson(value);
  if (type.typeId === DuckDBTypeId.DOUBLE || type.typeId === DuckDBTypeId.FLOAT) return Number.isFinite(value) ? value : null;
  return JsonDuckDBValueConverter(value, type, converter);
}

// A JSON value (`to_json(...)`, `json_object(...)`) comes back as JSON, not as its text.
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Collects rows of a result reader as JSON objects, up to a row cap and a byte budget.
 *
 * @param reader - A DuckDBResultReader read until at least `maxRows + 1` rows or the end (DuckDBResultReader)
 * @param limits - `{maxRows, budget: {remainingBytes}}`; the budget is shared by every result of a call (object)
 * @returns `{rows, columns, row_count, truncated, truncated_reason}` (object)
 */
export function collectRows(reader, { maxRows, budget }) {
  const columns = reader.columnNames().map((name, index) => ({ name, type: reader.columnType(index).toString() }));
  // Top-level JSON columns: the row converter does not see their alias, nested ones go through toJsonValue.
  const jsonColumns = reader.columnNames().filter((_, index) => reader.columnType(index).alias === "JSON");
  const allRows = reader.convertRowObjects(toJsonValue).map((row) => {
    for (const name of jsonColumns) if (typeof row[name] === "string") row[name] = parseJson(row[name]);
    return row;
  });
  const rows = [];
  let truncatedReason = allRows.length > maxRows ? "max_rows" : null;
  for (const row of allRows.slice(0, maxRows)) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row));
    if (rowBytes > budget.remainingBytes) {
      truncatedReason = "max_result_bytes";
      break;
    }
    budget.remainingBytes -= rowBytes;
    rows.push(row);
  }
  return { rows, columns, row_count: rows.length, truncated: truncatedReason !== null, truncated_reason: truncatedReason };
}
