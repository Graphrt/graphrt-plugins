/**
 * Test harness: builds the plugin definition with injected test hosts and a captured action log, and returns a runner
 * for operations plus helpers. Nothing here reads real credentials or the network beyond 127.0.0.x and ::1.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";

/**
 * Creates a harness.
 *
 * @param options - `{environment, dependencies}`: extra env variables and definition dependency overrides (object)
 * @returns `{definition, run(name, args, {source}), runNode, runTool, logLines, directory, cleanup()}` (Promise<object>)
 */
export async function createHarness({ environment = {}, dependencies = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "browser-automation-test-"));
  const logLines = [];
  const definition = createPluginDefinition({ allowedTestHosts: ["127.0.0.1", "127.0.0.2"], writeLine: (line) => logLines.push(line), ...dependencies });
  const runner = createOperationRunner(definition, { BROWSER_AUTOMATION_SCREENSHOT_DIR: join(directory, "shots"), HOME: directory, ...environment });
  const run = (name, args, { source = "node", signal } = {}) => runner(name, args, { source, signal });
  return {
    definition,
    run,
    runNode: (name, args) => run(name, args, { source: "node" }),
    runTool: (name, args) => run(name, args, { source: "tool" }),
    logLines,
    directory,
    async cleanup() {
      await definition.closeAllClients();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Runs a promise and returns the PluginError it rejects with (or fails the test when it resolves). */
export async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to be refused, but it succeeded");
}
