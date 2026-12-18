/**
 * pptx-template plugin definition: fill a PowerPoint template (.pptx) from PPTX_TEMPLATE_INPUT_DIRS with
 * values and save the deck in PPTX_TEMPLATE_OUTPUT_DIR, or read a deck's texts back with a template map.
 *
 * There is no token and no network (`localOnly`, `noCredentials`). The template is checked for zip bombs
 * before unpacking, and the fill runs in a killable worker process under a memory budget.
 */
import { CALL_TIMEOUT_MS, createDeckClient, FILE_VARIABLES, LIMIT_VARIABLES } from "./lib/client.mjs";
import { deckOperations } from "./operations/fill-operation.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{runTask, fileAccessDependencies, fileSystem}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  return {
    name: "pptx-template",
    version: "1.1.0-beta.1",
    description: "Fill a PowerPoint template (.pptx) with values, keeping its formatting: {{key}}, list and table marks, or a template map for decks without marks; table cell colours from the data or a colour scale (heat map); QC flags for overflowing text, [QC] fields and table cells changed, and read takes the texts back out with the same map",
    extraEnv: [FILE_VARIABLES.inputDirs, FILE_VARIABLES.outputDir, FILE_VARIABLES.maxInputBytes, FILE_VARIABLES.maxOutputBytes, ...LIMIT_VARIABLES],
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 4 },
    createClient: ({ environment }) => createDeckClient(environment, dependencies),
    operations: deckOperations,
  };
}

export const pluginDefinition = createPluginDefinition();
