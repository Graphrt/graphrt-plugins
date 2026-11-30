/**
 * Checks the tool `effects` of every plugin built from shared/ (see scripts/lib/tool-effects.mjs): every tool
 * behind a send gate declares `send`, every tool behind a payment gate `pay`, and a plugin that declares effects
 * declares them on every tool.
 *
 * Usage: node scripts/check-tool-effects.mjs
 *   (exit 1 and a list of problems when any are found)
 */
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findSharedPlugins } from "./plugins.mjs";
import { findToolEffectProblems } from "./lib/tool-effects.mjs";

const problems = [];
for (const pluginDirectory of findSharedPlugins()) {
  const { pluginDefinition } = await import(pathToFileURL(join(pluginDirectory, "definition.mjs")));
  if (!pluginDefinition?.operations) {
    problems.push(`${basename(pluginDirectory)}: definition.mjs exports no pluginDefinition with operations`);
    continue;
  }
  problems.push(...findToolEffectProblems(pluginDefinition));
}
if (problems.length > 0) {
  console.error(`Tool effects are missing or wrong:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.error("Tool effects are consistent with the agent gates.");
