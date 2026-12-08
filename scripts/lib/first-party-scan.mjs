/**
 * The scan of the official plugins in CI (docs/plans/marketplace-publish-security.md section 9, P2): `graphrt plugin check` with
 * the first-party profile over every plugin, with the capabilities each plugin had when its baseline was last written
 * (`plugin-capabilities.json`). A `block` finding fails; so does a plugin that can do something its baseline says it could not
 * (a capability, a domain, a program it starts, a dependency): the baseline has to be rewritten in the same pull request, so a
 * reviewer sees the growth as a diff of that file. Findings of class `review` are listed, not failed.
 *
 * Nothing here runs a plugin: `graphrt plugin check` reads files. Text from a plugin (a finding's message, a file name) is only
 * written to the log through `safe`, which keeps it to one printable line.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CAPABILITIES_FILE_NAME = "plugin-capabilities.json";
export const CLI_PIN_FILE_NAME = "plugin-scan-cli.json";
export const BASELINE_SCHEMA = 1;
const CHECK_TIMEOUT_MS = 120_000;

/** What a log line must not carry: controls, bidi and zero width characters, line separators. */
const INVISIBLE = new RegExp("[" + ["0000-001f","007f-009f","00ad","200b-200f","2028-202e","2060-206f","feff","e0000-e007f"].map((range) => range.split("-").map((hex) => "\\u{" + hex + "}").join("-")).join("") + "]", "gu");

/** One printable line of at most `max` characters: for log lines that carry text of a plugin. */
export function safe(text, max = 160) {
  const line = String(text ?? "").replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The directories of the repository root that hold a plugin (a `graphrt-plugin.json`), by name. */
export function listFirstPartyPlugins(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && existsSync(join(root, entry.name, "graphrt-plugin.json")))
    .map((entry) => entry.name)
    .sort();
}

/** The pin of the CLI: `{version, asset, sha256}`, `version` null while no release has `plugin check`. */
export function readCliPin(root) {
  const pin = JSON.parse(readFileSync(join(root, CLI_PIN_FILE_NAME), "utf8"));
  if (pin.version !== null && (typeof pin.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pin.version))) throw new Error(`${CLI_PIN_FILE_NAME}: version must be null or x.y.z`);
  if (pin.version !== null && !/^[0-9a-f]{64}$/.test(pin.sha256 ?? "")) throw new Error(`${CLI_PIN_FILE_NAME}: a version needs the sha256 of its asset`);
  if (typeof pin.asset !== "string" || !/^[A-Za-z0-9._-]+$/.test(pin.asset)) throw new Error(`${CLI_PIN_FILE_NAME}: asset is not a file name`);
  return { version: pin.version, asset: pin.asset, sha256: pin.sha256 ?? null };
}

/** `plugin-capabilities.json`: `{schema, plugins: {name: capabilities}}`, or an empty one when the file is not there. */
export function readBaselines(root) {
  const path = join(root, CAPABILITIES_FILE_NAME);
  if (!existsSync(path)) return { schema: BASELINE_SCHEMA, plugins: {} };
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed.schema !== BASELINE_SCHEMA || parsed.plugins === null || typeof parsed.plugins !== "object" || Array.isArray(parsed.plugins)) throw new Error(`${CAPABILITIES_FILE_NAME}: unknown layout`);
  return parsed;
}

/** The file's text: plugins by name, keys in order, so the diff of a change is only what changed. */
export function renderBaselines(plugins) {
  const sorted = Object.fromEntries(Object.keys(plugins).sort().map((name) => [name, plugins[name]]));
  return `${JSON.stringify({ $comment: "What each official plugin could do when this file was last written, by `graphrt plugin check --profile first-party` (docs/plugin-scan.md). CI fails a plugin that can do more than this until the file is rewritten in the same pull request: node scripts/check-first-party-scan.mjs --write-baseline", schema: BASELINE_SCHEMA, plugins: sorted }, null, 2)}\n`;
}

/**
 * Runs `graphrt plugin check` on one plugin folder and parses its JSON report.
 *
 * @returns `{report}` or `{error}` with a sentence (object)
 */
export function checkPlugin({ graphrt, directory, baseline = null, run = spawnSync }) {
  const argumentList = ["plugin", "check", directory, "--profile", "first-party", "--format", "json"];
  let baselinePath = null;
  let scratch = null;
  try {
    if (baseline) {
      scratch = mkdtempSync(join(tmpdir(), "plugin-baseline-"));
      baselinePath = join(scratch, "baseline.json");
      writeFileSync(baselinePath, JSON.stringify(baseline));
      argumentList.push("--baseline", baselinePath);
    }
    const result = run(graphrt, argumentList, { encoding: "utf8", timeout: CHECK_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) return { error: `graphrt did not run: ${safe(result.error.message)}` };
    // Exit 1 is a rejected plugin and still has a report; 2 is bad usage or an unreadable input and has none.
    if (result.status !== 0 && result.status !== 1) return { error: `graphrt exited with ${result.status}: ${safe(result.stderr)}` };
    try {
      return { report: JSON.parse(result.stdout) };
    } catch {
      return { error: "graphrt did not print a JSON report" };
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What is wrong with a plugin's report: block findings, and growth over its baseline. `hasBaseline` is whether the plugin is in
 * `plugin-capabilities.json`.
 *
 * @returns `{problems, reviews}`: sentences for the log (problems fail the check), and how many findings need a look (object)
 */
export function judgeReport(report, { hasBaseline }) {
  const problems = [];
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  for (const finding of findings.filter((entry) => entry?.class === "block")) {
    problems.push(`block ${safe(finding.code, 60)} at ${safe(finding.file ?? "the plugin", 100)}${Number.isInteger(finding.line) ? `:${finding.line}` : ""}: ${safe(finding.message)}`);
  }
  if (report?.verdict === "reject" && problems.length === 0) problems.push("the scan rejected the plugin");
  if (!hasBaseline) {
    problems.push("it has no entry in plugin-capabilities.json: write it with `node scripts/check-first-party-scan.mjs --write-baseline` in this pull request");
  } else if (report?.baseline_compared !== true) {
    problems.push("the scan did not compare with the baseline");
  } else if (Array.isArray(report.permissions_added) && report.permissions_added.length > 0) {
    const added = report.permissions_added.slice(0, 10).map((entry) => `${safe(entry?.group, 30)} ${safe(entry?.item, 100)}`).join("; ");
    const more = report.permissions_added.length > 10 ? ` and ${report.permissions_added.length - 10} more` : "";
    problems.push(`it can do more than its baseline says (${added}${more}): if that is intended, rewrite plugin-capabilities.json in this pull request with \`node scripts/check-first-party-scan.mjs --write-baseline\``);
  }
  return { problems, reviews: findings.filter((entry) => entry?.class === "review").length };
}
