/**
 * Scans the official plugins with `graphrt plugin check --profile first-party` and compares each with its baseline in
 * plugin-capabilities.json (scripts/lib/first-party-scan.mjs). CI job `plugin-scan` runs it.
 *
 * Usage:
 *   node scripts/check-first-party-scan.mjs --graphrt <binary> [--only name,name]   check; exit 1 on a block finding or growth
 *   node scripts/check-first-party-scan.mjs --graphrt <binary> --write-baseline      rewrite plugin-capabilities.json (refuses a plugin with a block finding)
 *   node scripts/check-first-party-scan.mjs --print-pin                              print `version=` of plugin-scan-cli.json for the workflow
 *   ... --base-dir <dir>   with any of the above in CI: <dir> holds the plugin-scan-cli.json and plugin-capabilities.json of the base of
 *                          the pull request. Once the base pins a graphrt release the pin cannot be removed, lowered or changed without
 *                          a new version (it fails), and a change to the baseline or the pin is written to the job summary (--summary-file,
 *                          default $GITHUB_STEP_SUMMARY) with what each plugin can now do that it could not.
 *
 * Without `--graphrt`, while plugin-scan-cli.json has no version (no graphrt release has `plugin check` yet), it skips with a notice
 * and exits 0; with a pinned version and no binary it fails: a pinned job that does not scan is a job that guards nothing.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./plugins.mjs";
import { CAPABILITIES_FILE_NAME, CLI_PIN_FILE_NAME, checkPlugin, diffBaselines, judgeReport, listFirstPartyPlugins, pinProblems, readBasePin, readBaselines, readCliPin, renderBaselines, renderChangeSummary, safe } from "./lib/first-party-scan.mjs";
import { inert } from "./lib/scan-report.mjs";

function option(argumentList, name) {
  const at = argumentList.indexOf(name);
  return at === -1 ? null : (argumentList[at + 1] ?? null);
}

/** @returns The exit code (number) */
export function main(argumentList, { root = REPO_ROOT, log = console.error, out = console.log, run, environment = process.env } = {}) {
  const pin = readCliPin(root);
  const baseDirectory = option(argumentList, "--base-dir");
  if (baseDirectory && !argumentList.includes("--print-pin")) {
    const problems = pinProblems(readBasePin(baseDirectory), pin);
    for (const problem of problems) {
      log(problem);
      out(`::error title=the pin of the graphrt CLI::${safe(problem, 300)}`);
    }
    if (problems.length > 0) return 1;
    reportBaselineChange({ baseDirectory, root, pin, log, out, summaryFile: option(argumentList, "--summary-file") ?? environment.GITHUB_STEP_SUMMARY });
  }
  if (argumentList.includes("--print-pin")) {
    out(`version=${pin.version ?? ""}`);
    return 0;
  }
  const graphrt = option(argumentList, "--graphrt");
  if (!graphrt) {
    if (pin.version === null) {
      out(`::notice title=plugin scan skipped::graphrt has no release with \`plugin check\` yet (v0.12.1 is older than it); set the version and sha256 in ${CLI_PIN_FILE_NAME} to the first release that has it, and the job scans the official plugins.`);
      log(`plugin scan skipped: ${CLI_PIN_FILE_NAME} has no version (no graphrt release has \`plugin check\` yet)`);
      return 0;
    }
    log(`${CLI_PIN_FILE_NAME} pins graphrt ${pin.version} but no binary was given (--graphrt)`);
    return 1;
  }
  const only = option(argumentList, "--only")?.split(",").filter(Boolean) ?? null;
  const names = listFirstPartyPlugins(root).filter((name) => !only || only.includes(name));
  const baselines = readBaselines(root);
  const writing = argumentList.includes("--write-baseline");
  const next = writing ? { ...baselines.plugins } : null;
  let failures = 0;
  let reviews = 0;
  for (const name of names) {
    const baseline = baselines.plugins[name] ?? null;
    const checked = checkPlugin({ graphrt, directory: join(root, name), baseline: writing ? null : baseline, ...(run ? { run } : {}) });
    if (checked.error) {
      failures += 1;
      log(`${name}: ${checked.error}`);
      out(`::error title=${name}: plugin scan did not run::${safe(checked.error)}`);
      continue;
    }
    const judged = judgeReport(checked.report, { hasBaseline: writing ? true : Boolean(baseline) });
    reviews += judged.reviews;
    const blocks = judged.problems.filter((problem) => problem.startsWith("block ") || problem.startsWith("the scan rejected"));
    if (writing) {
      if (blocks.length > 0) {
        failures += 1;
        blocks.forEach((problem) => log(`${name}: ${problem}`));
      } else next[name] = checked.report.capabilities;
      continue;
    }
    if (judged.problems.length > 0) {
      failures += 1;
      for (const problem of judged.problems) {
        log(`${name}: ${problem}`);
        out(`::error title=${name}: plugin scan::${safe(problem, 400)}`);
      }
    }
  }
  if (writing) {
    if (failures > 0) {
      log("plugin-capabilities.json was not written: a plugin has a block finding, and a baseline only comes from a plugin that passes");
      return 1;
    }
    const known = new Set(listFirstPartyPlugins(root));
    for (const name of Object.keys(next)) if (!known.has(name)) delete next[name];
    writeFileSync(join(root, CAPABILITIES_FILE_NAME), renderBaselines(next));
    log(`${CAPABILITIES_FILE_NAME} written for ${Object.keys(next).length} plugins`);
    return 0;
  }
  for (const name of Object.keys(baselines.plugins)) {
    if (!only && !names.includes(name)) {
      failures += 1;
      log(`${name}: it has an entry in ${CAPABILITIES_FILE_NAME} but is not a plugin of this repository: remove the entry`);
    }
  }
  log(`${names.length} plugins scanned, ${failures} failed, ${reviews} findings of class review (not a failure)`);
  return failures > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

/** A pull request that changes the baseline or the pin is marked: a warning, and a summary of what each plugin can now do that it could not. */
function reportBaselineChange({ baseDirectory, root, pin, log, out, summaryFile }) {
  const basePath = join(baseDirectory, CAPABILITIES_FILE_NAME);
  const baseBaselines = existsSync(basePath) ? JSON.parse(readFileSync(basePath, "utf8")) : null;
  const diff = diffBaselines(baseBaselines, readBaselines(root));
  const basePin = readBasePin(baseDirectory);
  const describe = (value) => (value ? `${value.version ?? "none"} ${value.sha256 ? value.sha256.slice(0, 12) : ""}`.trim() : "none");
  const pinChanged = describe(basePin) !== describe(pin);
  if (diff.plugins.length === 0 && !pinChanged) return;
  const summary = renderChangeSummary({ diff, pinChange: pinChanged ? `${describe(basePin)} -> ${describe(pin)}` : null, inert });
  const grew = diff.plugins.filter((plugin) => plugin.added.length > 0).length;
  out(`::warning title=the scan baseline changes::${diff.plugins.length} plugin entries of ${CAPABILITIES_FILE_NAME} differ from the base (${grew} can do more)${pinChanged ? `, and the pinned graphrt changes (${describe(basePin)} -> ${describe(pin)})` : ""}; read the job summary`);
  log(summary);
  if (summaryFile) appendFileSync(summaryFile, summary);
}
