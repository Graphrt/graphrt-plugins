/**
 * excel-csv plugin definition: list sheets, read, write and convert CSV/TSV
 * and XLSX files inside EXCEL_CSV_INPUT_DIRS (for workflow nodes, the project
 * folder when it is unset), writing new files to EXCEL_CSV_OUTPUT_DIR.
 *
 * There is no token and no network (`localOnly`, `noCredentials`). XLSX
 * files are checked for zip bombs before unpacking; all parsing runs in a
 * killable worker process under a memory budget (heap cap and RSS watchdog)
 * and a cell budget; CSV output is protected against formula injection.
 */
import { CALL_TIMEOUT_MS, createTableClient, FILE_VARIABLES, LIMIT_VARIABLES } from "./lib/client.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { blockOperations } from "./operations/block-operations.mjs";
import { tableOperations } from "./operations/table-operations.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{runTask, fileAccessDependencies}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  const definition = {
    name: "excel-csv",
    version: "1.0.1",
    minGraphrtVersion: "0.8.0",
    description: "Local CSV/TSV and XLSX files: list sheets, read rows (sheet, A1 range, header row, row cap; formulas as values), write and convert, and extract_blocks: the titled tables of a summary sheet as named facts, with CSV-injection protection",
    extraEnv: [FILE_VARIABLES.inputDirs, FILE_VARIABLES.outputDir, FILE_VARIABLES.maxInputBytes, FILE_VARIABLES.maxOutputBytes, ...LIMIT_VARIABLES],
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 4 },
    createClient: ({ environment, workflowDir }) => createTableClient(environment, { ...dependencies, workflowDir }),
    operations: [...tableOperations, ...blockOperations],
  };
  // write and convert create new files (never overwrite) in EXCEL_CSV_OUTPUT_DIR; the rest only read.
  return withToolEffects(definition, { read: ["list_sheets", "read", "extract_blocks"], write: ["write", "convert"] });
}

export const pluginDefinition = createPluginDefinition();
