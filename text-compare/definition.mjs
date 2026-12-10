/**
 * text-compare plugin definition: compares a written narrative with a reference text and renders Markdown
 * reports. No network, no files, no model: texts in, texts out. The reference text and the rubric belong to
 * the person's project (a Markdown or YAML file), never to the plugin.
 */
import { textOperations } from "./operations/text-operations.mjs";

/**
 * @returns Plugin definition for the shared runner (object)
 */
export function createTextCompareDefinition() {
  return {
    name: "text-compare",
    // Declared for the plugin sandbox: texts in, texts out. No network, no files, no other program.
    sandbox: { exec: false },
    version: "0.1.0",
    description: "Compare a written narrative with a reference text, entry by entry, with no model (numbers both have, numbers only one has, rubric issues), and render a Markdown report of checks",
    localOnly: true,
    limits: { timeout_ms: 30000, max_concurrency: 4 },
    resolveAccessToken: () => "local",
    createClient: () => ({}),
    operations: textOperations,
  };
}

export const pluginDefinition = createTextCompareDefinition();
