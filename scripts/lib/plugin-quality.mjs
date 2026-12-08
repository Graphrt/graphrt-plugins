/**
 * The quality gate every plugin must pass (scripts/check-plugin-quality.mjs runs it in `npm run check`).
 *
 * Rules, each with an id used in `quality-baseline.json`:
 * - `manifest`: graphrt-plugin.json has its required fields, a valid SemVer `version`, a sensible
 *   `min_graphrt_version` (never a 1.0.0 or pre-release placeholder) and well-formed nodes.
 * - `capability-tests`: every node (capability) is exercised by a test: its kind (or short name) appears in the
 *   plugin's tests, or the plugin runs the shared contract tests that walk every operation.
 * - `dependency-pinning`: npm dependencies are exact versions (the lockfile is not the only thing that pins them).
 * - `dangerous-code`: no `eval`, `new Function` or `shell: true` in plugin source (shell-exec is the one plugin
 *   whose purpose is running commands, and it is not exempt from review, only from this textual rule).
 * - `npm-audit`: no high or critical advisory in production dependencies (scripts/audit-dependencies.mjs, its own CI job
 *   because it needs the network).
 * - `stable-version`: a version 1.0.0 or newer without a pre-release suffix is a production release, so the plugin
 *   cannot be `experimental` in plugin-status.json (unofficial access, scraping, ToS risk): fix that first or ship
 *   `1.0.0-beta.N`. No baseline.
 * - `experimental-version`: a plugin marked `experimental` must use a pre-release version (`0.2.2-experimental.1`, any
 *   suffix), so it is published to the beta channel only and never offered as production. No baseline.
 * - `secrets`: no tracked file holds something that looks like a real credential. No baseline: remove the secret
 *   and rotate it.
 *
 * Known violations that predate the gate are listed in `quality-baseline.json` (`{rule: {plugin: reason}}`). The
 * baseline is a ratchet: a violation that is not listed fails, and a listed entry that no longer applies fails too,
 * so the list only ever shrinks.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const QUALITY_BASELINE_FILE_NAME = "quality-baseline.json";
/** Checked by scripts/audit-dependencies.mjs (it needs the network), not by checkPlugin. */
export const AUDIT_RULE = "npm-audit";
export const BASELINED_RULES = ["manifest", "capability-tests", "dependency-pinning", "dangerous-code"];

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PLAIN_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EXACT_NPM_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MIN_DESCRIPTION_LENGTH = 20;
const MIN_NODE_DESCRIPTION_LENGTH = 5;
/** Shared contract tests walk every operation of a plugin, so a plugin that runs them covers all its capabilities. */
const CONTRACT_TEST_PATTERN = /describeRestPluginContract/;
const DANGEROUS_CODE_PATTERN = /(?<![\w$.])eval\(|new Function\(|shell:\s*true/;
const SECRET_PATTERNS = [
  { label: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{40}/ },
  { label: "AWS access key id", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/ },
  { label: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { label: "OpenAI-style API key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/ },
  { label: "Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}/ },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "Stripe live key", pattern: /\b[sr]k_live_[0-9A-Za-z]{20,}/ },
  { label: "SendGrid key", pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/ },
];
/** A line that says it is a fake (documentation keys such as AKIAIOSFODNN7EXAMPLE) is not a leak. */
const FAKE_MARKER_PATTERN = /example|fake|dummy|placeholder|not-a-real|redacted|test-|garbage/i;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "upstream"]);
const TEXT_FILE_PATTERN = /\.(mjs|js|cjs|ts|json|md|yaml|yml|txt|sh|toml|rs|html|css|svg|env|example)$/i;
const MAX_SCANNED_FILE_BYTES = 2_000_000;

/**
 * Compares two plain `x.y.z` versions.
 *
 * @param left - Version (string)
 * @param right - Version (string)
 * @returns Negative, zero or positive like a comparator (number)
 */
function comparePlainVersions(left, right) {
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

/**
 * Lists everything wrong with one plugin manifest.
 *
 * @param manifest - Parsed graphrt-plugin.json (object)
 * @param directoryName - The plugin's directory name (string)
 * @returns Human-readable problems, empty when the manifest passes (string[])
 */
export function findManifestProblems(manifest, directoryName) {
  const problems = [];
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return ["the manifest is not a JSON object"];
  if (manifest.name !== directoryName) problems.push(`name \`${manifest.name}\` must equal the directory name \`${directoryName}\``);
  if (typeof manifest.name !== "string" || !PLUGIN_NAME_PATTERN.test(manifest.name)) problems.push("name must be lowercase words joined by hyphens");
  if (typeof manifest.version !== "string" || !SEMVER_PATTERN.test(manifest.version)) problems.push(`version \`${manifest.version}\` is not valid SemVer (x.y.z or x.y.z-beta.1)`);
  if (typeof manifest.description !== "string" || manifest.description.trim().length < MIN_DESCRIPTION_LENGTH) problems.push(`description is missing or shorter than ${MIN_DESCRIPTION_LENGTH} characters`);
  if (typeof manifest.license !== "string" || manifest.license.trim() === "") problems.push("license is missing (an SPDX id such as Apache-2.0)");
  if (typeof manifest.runtime !== "string" || manifest.runtime === "") problems.push("runtime is missing");
  if (manifest.permissions === null || typeof manifest.permissions !== "object" || Array.isArray(manifest.permissions)) problems.push("permissions must be an object (declare the minimum the plugin needs)");

  if (manifest.min_graphrt_version !== undefined) {
    const minimum = manifest.min_graphrt_version;
    if (typeof minimum !== "string" || !PLAIN_VERSION_PATTERN.test(minimum)) {
      problems.push(`min_graphrt_version \`${minimum}\` must be a plain x.y.z (no pre-release suffix)`);
    } else if (comparePlainVersions(minimum, "0.1.0") < 0 || comparePlainVersions(minimum, "1.0.0") >= 0) {
      problems.push(`min_graphrt_version \`${minimum}\` is a placeholder: use the oldest graphrt release that really runs the plugin (0.x)`);
    }
  }

  if (manifest.runtime === "mcp") return problems;
  const hasTemplates = Array.isArray(manifest.templates) && manifest.templates.length > 0;
  if ((!Array.isArray(manifest.nodes) || manifest.nodes.length === 0) && hasTemplates) return problems;
  if (!Array.isArray(manifest.nodes) || manifest.nodes.length === 0) {
    problems.push("nodes must list at least one capability");
    return problems;
  }
  const seenKinds = new Set();
  for (const node of manifest.nodes) {
    const label = `node \`${node?.kind}\``;
    if (typeof node?.kind !== "string" || !node.kind.includes(".")) {
      problems.push(`${label}: kind must look like \`<plugin>.<operation>\``);
      continue;
    }
    if (seenKinds.has(node.kind)) problems.push(`${label}: listed twice`);
    seenKinds.add(node.kind);
    if (manifest.allow_unprefixed_kinds !== true && !node.kind.startsWith(`${manifest.name}.`)) problems.push(`${label}: kind must start with \`${manifest.name}.\``);
    if (typeof node.title !== "string" || node.title.trim() === "") problems.push(`${label}: title is missing (people see it in the app)`);
    if (typeof node.description !== "string" || node.description.trim().length < MIN_NODE_DESCRIPTION_LENGTH) problems.push(`${label}: description is missing or too short`);
    if (node.config_schema === null || typeof node.config_schema !== "object" || node.config_schema.type !== "object") problems.push(`${label}: config_schema must be a JSON Schema object`);
  }
  return problems;
}

/**
 * A production version (1.0.0 or newer, no pre-release suffix) of an experimental plugin.
 *
 * @param manifest - Parsed graphrt-plugin.json (object)
 * @param statusEntry - The plugin's plugin-status.json entry, if any (object|undefined)
 * @returns Human-readable problems (string[])
 */
export function findStableVersionProblems(manifest, statusEntry) {
  const match = PLAIN_VERSION_PATTERN.exec(manifest.version ?? "");
  if (!match || Number(match[1]) < 1 || statusEntry?.status !== "experimental") return [];
  return [`version ${manifest.version} is a production release but plugin-status.json marks the plugin \`experimental\` (${statusEntry.reason ?? "no reason"}); resolve that first or release it as ${match[1]}.0.0-beta.1`];
}

/**
 * An `experimental` plugin released without a pre-release suffix.
 *
 * @param manifest - Parsed graphrt-plugin.json (object)
 * @param statusEntry - The plugin's plugin-status.json entry, if any (object|undefined)
 * @returns Human-readable problems (string[])
 */
export function findExperimentalVersionProblems(manifest, statusEntry) {
  if (statusEntry?.status !== "experimental" || typeof manifest.version !== "string" || manifest.version.includes("-")) return [];
  return [`plugin-status.json marks the plugin \`experimental\`, so version ${manifest.version} needs a pre-release suffix (for example ${manifest.version}-experimental.1) to stay out of the stable channel`];
}

/**
 * Lists the capabilities (node kinds) that no test mentions.
 *
 * @param manifest - Parsed graphrt-plugin.json (object)
 * @param testText - All test files of the plugin, concatenated (string)
 * @returns Human-readable problems (string[])
 */
export function findCapabilityTestProblems(manifest, testText) {
  if (manifest.runtime === "mcp") return [];
  if (testText === "") return ["the plugin has no tests"];
  if (CONTRACT_TEST_PATTERN.test(testText)) return [];
  const uncovered = (manifest.nodes ?? [])
    .map((node) => node.kind)
    .filter((kind) => typeof kind === "string")
    .filter((kind) => {
      const shortName = kind.split(".").slice(1).join(".") || kind;
      return !testText.includes(kind) && !testText.includes(shortName);
    });
  return uncovered.length === 0 ? [] : [`no test mentions: ${uncovered.join(", ")}`];
}

/**
 * Lists npm dependencies that are not an exact version.
 *
 * @param packageJson - Parsed package.json (object)
 * @returns Human-readable problems (string[])
 */
export function findDependencyPinningProblems(packageJson) {
  const problems = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [packageName, range] of Object.entries(packageJson[section] ?? {})) {
      if (!EXACT_NPM_VERSION_PATTERN.test(range)) problems.push(`${section}.${packageName} is \`${range}\`, not an exact version`);
    }
  }
  return problems;
}

/**
 * Finds `eval`, `new Function` and `shell: true` in source text.
 *
 * @param sourceText - Source of one file (string)
 * @returns 1-based line numbers (number[])
 */
export function findDangerousCodeLines(sourceText) {
  return sourceText.split("\n").flatMap((line, index) => (DANGEROUS_CODE_PATTERN.test(line) ? [index + 1] : []));
}

/**
 * Finds text that looks like a real credential.
 *
 * @param sourceText - Text of one file (string)
 * @returns One entry per hit: `{line, label}` (object[])
 */
export function findSecretLines(sourceText) {
  const hits = [];
  sourceText.split("\n").forEach((line, index) => {
    if (FAKE_MARKER_PATTERN.test(line)) return;
    for (const { label, pattern } of SECRET_PATTERNS) {
      if (pattern.test(line)) hits.push({ line: index + 1, label });
    }
  });
  return hits;
}

/**
 * Lists the files under a directory, skipping node_modules and similar.
 *
 * @param directory - Absolute directory (string)
 * @returns Absolute file paths (string[])
 */
export function listFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(entryPath));
    else if (entry.isFile()) files.push(entryPath);
  }
  return files;
}

/**
 * Reads a text file for scanning; null when it is not text or too large.
 *
 * @param filePath - Absolute path (string)
 * @returns The text, or null (string|null)
 */
function readScannableText(filePath) {
  if (!TEXT_FILE_PATTERN.test(filePath) || statSync(filePath).size > MAX_SCANNED_FILE_BYTES) return null;
  return readFileSync(filePath, "utf8");
}

/**
 * Runs every rule over one plugin directory.
 *
 * @param repositoryRoot - Absolute repository root (string)
 * @param pluginName - Plugin directory name (string)
 * @param statuses - plugin-status.json content (object, default none)
 * @returns Problems per rule id (`{manifest: string[], ...}`) (object)
 */
export function checkPlugin(repositoryRoot, pluginName, statuses = {}) {
  const pluginDirectory = join(repositoryRoot, pluginName);
  const manifest = JSON.parse(readFileSync(join(pluginDirectory, "graphrt-plugin.json"), "utf8"));
  const files = listFiles(pluginDirectory);
  const testPrefix = join(pluginDirectory, "test");
  const testText = files.filter((file) => file.startsWith(testPrefix) && file.endsWith(".mjs")).map((file) => readFileSync(file, "utf8")).join("\n");
  const packageJsonPath = join(pluginDirectory, "package.json");

  const dangerousCode = files
    .filter((file) => /\.(mjs|js|cjs)$/.test(file) && !file.startsWith(testPrefix))
    .flatMap((file) => {
      const lines = findDangerousCodeLines(readFileSync(file, "utf8"));
      return lines.length === 0 ? [] : [`${relative(repositoryRoot, file)}:${lines.join(",")}`];
    });
  const secrets = files.flatMap((file) => {
    const text = readScannableText(file);
    if (text === null) return [];
    return findSecretLines(text).map(({ line, label }) => `${relative(repositoryRoot, file)}:${line} looks like a ${label}`);
  });

  return {
    manifest: findManifestProblems(manifest, pluginName),
    "capability-tests": findCapabilityTestProblems(manifest, testText),
    "dependency-pinning": existsSync(packageJsonPath) ? findDependencyPinningProblems(JSON.parse(readFileSync(packageJsonPath, "utf8"))) : [],
    "dangerous-code": dangerousCode.length === 0 ? [] : [`eval, new Function or shell: true in ${dangerousCode.join("; ")}`],
    "stable-version": findStableVersionProblems(manifest, statuses[pluginName]),
    "experimental-version": findExperimentalVersionProblems(manifest, statuses[pluginName]),
    secrets,
  };
}

/**
 * Applies the baseline: violations it lists are allowed, everything else is a failure, and so is a baseline entry
 * that no longer applies.
 *
 * @param resultsByPlugin - `{plugin: {rule: string[]}}` from checkPlugin (object)
 * @param baseline - `{rule: {plugin: reason}}` (object)
 * @param pluginNames - Every plugin directory (string[])
 * @returns Failures to print (string[])
 */
export function applyBaseline(resultsByPlugin, baseline, pluginNames) {
  const failures = [];
  const knownPlugins = new Set(pluginNames);
  for (const [rule, entries] of Object.entries(baseline)) {
    if (rule === AUDIT_RULE) continue;
    if (!BASELINED_RULES.includes(rule)) {
      failures.push(`${QUALITY_BASELINE_FILE_NAME}: \`${rule}\` is not a baselined rule (${BASELINED_RULES.join(", ")})`);
      continue;
    }
    for (const [pluginName, reason] of Object.entries(entries)) {
      if (!knownPlugins.has(pluginName)) failures.push(`${QUALITY_BASELINE_FILE_NAME}: ${rule}: \`${pluginName}\` is not a plugin`);
      else if (typeof reason !== "string" || reason.trim() === "") failures.push(`${QUALITY_BASELINE_FILE_NAME}: ${rule}: \`${pluginName}\` needs a reason`);
      else if ((resultsByPlugin[pluginName]?.[rule] ?? []).length === 0) failures.push(`${QUALITY_BASELINE_FILE_NAME}: ${rule}: \`${pluginName}\` now passes; remove it from the baseline`);
    }
  }
  for (const [pluginName, results] of Object.entries(resultsByPlugin)) {
    for (const [rule, problems] of Object.entries(results)) {
      if (problems.length === 0) continue;
      if (BASELINED_RULES.includes(rule) && Object.hasOwn(baseline[rule] ?? {}, pluginName)) continue;
      for (const problem of problems) failures.push(`${pluginName}: ${rule}: ${problem}`);
    }
  }
  return failures;
}
