/**
 * Fails when a plugin's production dependencies have a high or critical npm advisory (`npm audit`, needs the
 * network, so it is its own CI job and not part of `npm run check`). Plugins with a package-lock.json are audited;
 * a known, reviewed exception goes in quality-baseline.json under `npm-audit` with the reason, and an entry that
 * no longer applies fails so the list shrinks.
 *
 * Usage: node scripts/audit-dependencies.mjs [plugin...]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";
import { AUDIT_RULE, QUALITY_BASELINE_FILE_NAME } from "./lib/plugin-quality.mjs";

const baselinePath = join(REPO_ROOT, QUALITY_BASELINE_FILE_NAME);
const accepted = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8"))[AUDIT_RULE] ?? {} : {};
const requested = process.argv.slice(2);
const candidates = requested.length > 0 ? requested : ["", ...(await import("./lib/plugin-package.mjs")).listPluginNames()];

const failures = [];
const audited = [];
for (const name of candidates) {
  const directory = join(REPO_ROOT, name);
  if (!existsSync(join(directory, "package-lock.json"))) continue;
  const result = spawnSync("npm", ["audit", "--omit=dev", "--audit-level=high", "--json"], { cwd: directory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    failures.push(`${name || "root"}: npm audit gave no readable result (${(result.stderr || result.error?.message || "").trim().slice(0, 200)})`);
    continue;
  }
  if (report.error) {
    failures.push(`${name || "root"}: npm audit failed: ${report.error.summary ?? report.error.code}`);
    continue;
  }
  const counts = report.metadata?.vulnerabilities ?? {};
  const serious = (counts.high ?? 0) + (counts.critical ?? 0);
  audited.push(name || "root");
  if (serious > 0 && !Object.hasOwn(accepted, name)) {
    const packages = Object.entries(report.vulnerabilities ?? {}).filter(([, entry]) => ["high", "critical"].includes(entry.severity)).map(([packageName, entry]) => `${packageName} (${entry.severity})`);
    failures.push(`${name || "root"}: ${serious} high or critical advisories: ${packages.join(", ")}. Update the dependency, or record a reviewed exception with its reason under \`${AUDIT_RULE}\` in ${QUALITY_BASELINE_FILE_NAME}`);
  } else if (serious === 0 && Object.hasOwn(accepted, name)) {
    failures.push(`${name}: no longer has a high or critical advisory; remove it from \`${AUDIT_RULE}\` in ${QUALITY_BASELINE_FILE_NAME}`);
  }
}
if (failures.length > 0) {
  console.error(`npm audit failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.error(`npm audit (high and above, production dependencies): ${audited.length} lockfiles clean or accepted.`);
