/**
 * The quality gate for every plugin (rules in scripts/lib/plugin-quality.mjs): manifest fields and versions, a test
 * for every capability, exact npm versions, no eval/shell:true, no leaked credentials.
 *
 * Usage: node scripts/check-plugin-quality.mjs [--write-baseline]
 *   --write-baseline  rewrite quality-baseline.json from the current violations (maintainers only: a PR that
 *                     adds entries needs a reason in review; the list is meant to shrink)
 *   (exit 1 and a list of problems when any are found)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";
import { readPluginStatuses } from "./lib/plugin-status.mjs";
import { listPluginNames } from "./lib/plugin-package.mjs";
import { AUDIT_RULE, BASELINED_RULES, QUALITY_BASELINE_FILE_NAME, applyBaseline, checkPlugin } from "./lib/plugin-quality.mjs";

const pluginNames = listPluginNames();
const statuses = readPluginStatuses();
const resultsByPlugin = Object.fromEntries(pluginNames.map((pluginName) => [pluginName, checkPlugin(REPO_ROOT, pluginName, statuses)]));
const baselinePath = join(REPO_ROOT, QUALITY_BASELINE_FILE_NAME);

if (process.argv.includes("--write-baseline")) {
  const previous = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
  const baseline = Object.fromEntries(BASELINED_RULES.map((rule) => [rule, {}]));
  if (previous[AUDIT_RULE]) baseline[AUDIT_RULE] = previous[AUDIT_RULE];
  for (const [pluginName, results] of Object.entries(resultsByPlugin)) {
    for (const rule of BASELINED_RULES) {
      if (results[rule].length > 0) baseline[rule][pluginName] = results[rule][0].slice(0, 160);
    }
  }
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  console.error(`${QUALITY_BASELINE_FILE_NAME} written`);
  process.exit(0);
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const failures = applyBaseline(resultsByPlugin, baseline, pluginNames);
if (failures.length > 0) {
  console.error(`Plugin quality gate failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
const baselined = Object.values(baseline).reduce((total, entries) => total + Object.keys(entries).length, 0);
console.error(`${pluginNames.length} plugins pass the quality gate (${baselined} known exceptions in ${QUALITY_BASELINE_FILE_NAME}).`);
