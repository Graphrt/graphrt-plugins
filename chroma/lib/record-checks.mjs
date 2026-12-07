/**
 * Argument checks Chroma's declarative parameters cannot express, run before any request is sent so a mistake gets a
 * plain message instead of a server error (or, for deletes, instead of an unintended wide delete):
 * - add/upsert/update: at least one id, one embedding per id, every embedding a non-empty list of numbers, and
 *   documents/metadatas/uris with one entry per id.
 * - query_records: at least one query embedding, each a non-empty list of numbers.
 * - delete_records: at least one of ids, where, where_document (an empty call must never mean "everything").
 *
 * Arguments may still be JSON text when they come from a template, so arrays and objects are parsed first. Values that
 * cannot be parsed are left for the declarative layer's own type check.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const RECORD_FIELDS = ["documents", "metadatas", "uris"];

function invalid(message) {
  return new PluginError(message, { kind: "invalid_input" });
}

function parseJsonText(value, opening) {
  if (typeof value !== "string" || !value.trim().startsWith(opening)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function asArray(value) {
  return parseJsonText(value, "[");
}

function isFilled(value) {
  const parsed = parseJsonText(value, "{");
  if (Array.isArray(parsed)) return parsed.length > 0;
  if (parsed && typeof parsed === "object") return Object.keys(parsed).length > 0;
  return parsed !== undefined && parsed !== null && parsed !== "";
}

function assertEmbeddingList(name, embeddings) {
  embeddings.forEach((embedding, index) => {
    const vector = asArray(embedding);
    const isNumberList = Array.isArray(vector) && vector.length > 0 && vector.every((entry) => typeof entry === "number" && Number.isFinite(entry));
    if (!isNumberList) throw invalid(`\`${name}\` entry ${index + 1} must be a non-empty list of numbers`);
  });
}

/**
 * Checks the arguments of add_records, upsert_records and update_records.
 *
 * @param args - Raw operation arguments (object)
 * @param options - `{embeddingsRequired}` (object); update_records may leave embeddings out
 * @throws PluginError kind `invalid_input` - empty ids, a list whose length differs from ids, or a bad embedding
 */
export function assertRecordWriteArgs(args, { embeddingsRequired }) {
  const ids = asArray(args.ids);
  if (!Array.isArray(ids)) return;
  if (ids.length === 0) throw invalid("`ids` needs at least one record id");
  if (ids.some((id) => typeof id === "string" && id.trim() === "")) throw invalid("`ids` must not contain an empty id");
  if (new Set(ids.map(String)).size !== ids.length) throw invalid("`ids` must not repeat an id within one call");
  const lists = { ...Object.fromEntries(RECORD_FIELDS.map((field) => [field, args[field]])), embeddings: args.embeddings };
  for (const [field, rawValue] of Object.entries(lists)) {
    if (rawValue === undefined || rawValue === null || rawValue === "") {
      if (field === "embeddings" && embeddingsRequired) throw invalid("`embeddings` is required: one embedding per id");
      continue;
    }
    const list = asArray(rawValue);
    if (!Array.isArray(list)) continue;
    if (list.length !== ids.length) throw invalid(`\`${field}\` has ${list.length} entries but \`ids\` has ${ids.length}; give one per id`);
    if (field === "embeddings") assertEmbeddingList(field, list);
  }
}

/**
 * Checks the arguments of query_records.
 *
 * @param args - Raw operation arguments (object)
 * @throws PluginError kind `invalid_input` - no query embedding, or one that is not a list of numbers
 */
export function assertQueryArgs(args) {
  const queries = asArray(args.query_embeddings);
  if (!Array.isArray(queries)) return;
  if (queries.length === 0) throw invalid("`query_embeddings` needs at least one embedding");
  assertEmbeddingList("query_embeddings", queries);
}

/**
 * Checks the arguments of delete_records.
 *
 * @param args - Raw operation arguments (object)
 * @throws PluginError kind `invalid_input` - none of ids, where, where_document given
 */
export function assertDeleteArgs(args) {
  if (!isFilled(args.ids) && !isFilled(args.where) && !isFilled(args.where_document)) {
    throw invalid("delete_records needs `ids`, `where` or `where_document`; it will not delete a whole collection (use delete_collection for that)");
  }
}

/**
 * Returns the definition with the checks above run before the matching operations send anything.
 *
 * @param pluginDefinition - Definition from defineRestPlugin (object)
 * @returns A new definition; other operations are unchanged (object)
 */
export function withRecordChecks(pluginDefinition) {
  const checks = {
    add_records: (args) => assertRecordWriteArgs(args, { embeddingsRequired: true }),
    upsert_records: (args) => assertRecordWriteArgs(args, { embeddingsRequired: true }),
    update_records: (args) => assertRecordWriteArgs(args, { embeddingsRequired: false }),
    query_records: assertQueryArgs,
    delete_records: assertDeleteArgs,
  };
  const operations = pluginDefinition.operations.map((operation) => {
    const check = checks[operation.name];
    if (!check) return operation;
    return {
      ...operation,
      run: (context) => {
        check(context.args ?? {});
        return operation.run(context);
      },
    };
  });
  return { ...pluginDefinition, operations };
}
