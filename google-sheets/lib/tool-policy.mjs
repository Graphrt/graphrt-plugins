/**
 * Agent-tool limits: an opt-in env for overwriting writes, and a cap on how many cells a tool call returns.
 * Workflow nodes (`source: "node"`) are never affected: a person chose that call.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const OVERWRITE_OPT_IN_ENV = "GOOGLE_SHEETS_TOOL_ALLOW_OVERWRITE";
export const MAX_TOOL_CELLS = 5000;

/**
 * Returns the operation refused for agent tools unless `$envName` is "1". Sets `toolOptInEnv` so the repo
 * checks (scripts/check-tool-effects.mjs) see the gate.
 *
 * @param operation - Operation definition (object)
 * @param envName - Opt-in env var name (string)
 * @returns A new operation (object)
 * @throws PluginError kind `permission_denied` - At run time, for a tool call without the opt-in
 */
export function requireToolOptIn(operation, envName) {
  return {
    ...operation,
    toolOptInEnv: envName,
    run: (context) => {
      if (context.source === "tool" && context.environment?.[envName] !== "1") {
        throw new PluginError(
          `\`${operation.name}\` overwrites or erases existing cells, so an agent may only use it when ${envName}=1 is set; ask a person to run it as a workflow step or to allow it`,
          { kind: "permission_denied" },
        );
      }
      return operation.run(context);
    },
  };
}

/**
 * Cuts value ranges to at most MAX_TOOL_CELLS cells in total (whole rows only, at least one row), so a big sheet
 * cannot flood an agent's context. Says so when it cut anything.
 *
 * @param valueRanges - `[{range, major_dimension, values}]` (object[])
 * @returns `{valueRanges, truncated}` where truncated is false or a message (object)
 */
export function capValueRangesForTool(valueRanges) {
  let remainingCells = MAX_TOOL_CELLS;
  let isCut = false;
  const cappedRanges = valueRanges.map((valueRange) => {
    const keptRows = [];
    for (const row of valueRange.values) {
      if (keptRows.length > 0 && row.length > remainingCells) break;
      keptRows.push(row);
      remainingCells -= row.length;
      if (remainingCells <= 0) break;
    }
    if (keptRows.length < valueRange.values.length) isCut = true;
    return { ...valueRange, values: keptRows };
  });
  return { valueRanges: cappedRanges, truncated: isCut };
}
