/**
 * The scan report in the body of a review pull request (docs/plans/marketplace-publish-security.md, phase 1 and 14.1).
 * It is made from the scan record of the submission, the scan record of the last published version of the same
 * plugin (when there is one) and, optionally, the answer of the engine's `compare`. The reviewer is one person who
 * should read it in a minute or two, so the order is: a summary that fits one screen (verdict, first submission or
 * update, what was added), then only the files that changed, are new or were removed with their new findings, then
 * the findings inherited from the published version in a closed section.
 *
 * Everything that comes from the archive (file names, the text of a finding, a capability name, a domain) is untrusted
 * input for this markdown. It is only ever written inside an inline code span, after control, bidi and zero width
 * characters are removed, newlines are gone and the length is cut: inside a code span GitHub renders no markdown, no
 * link, no mention, no issue reference and no HTML, and the span cannot be closed from the inside because its fence is
 * longer than any run of backticks in the text. Nothing here is passed to a shell: the body goes to `gh` through a file.
 */
import { MANIFEST_FILE_NAME } from "./plugin-package.mjs";

/** The label of a submission that only raises the version number. */
export const VERSION_BUMP_LABEL = "version-bump-only";
export const VERSION_BUMP_LABEL_DESCRIPTION = "The scan found nothing but a higher version number; a reviewer still reads and merges it";
const PACKAGE_JSON = "package.json";

const MAX_TEXT = 160;
const MAX_LISTED_FINDINGS = 40;
const MAX_LISTED_FILES = 40;
const MAX_LISTED_ITEMS = 25;
const MAX_REPORT_CHARS = 45_000;

// Control characters, bidi controls and overrides, zero width characters, line and paragraph separators, the BOM.
const INVISIBLE = new RegExp("[" + ["0000-001f","007f-009f","00ad","061c","180e","200b-200f","2028-202e","2060-206f","feff","fff9-fffb"].map((range) => range.split("-").map((hex) => "\\u" + hex).join("-")).join("") + "]", "gu");

/**
 * Text from the archive as an inline code span: readable, inert and one line.
 *
 * @param text - Anything (unknown)
 * @param max - Longest text kept, in characters (number)
 * @returns Markdown (string)
 */
export function inert(text, max = MAX_TEXT) {
  let value = typeof text === "string" ? text : text === null || text === undefined ? "" : String(text);
  value = value.replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
  const characters = Array.from(value);
  if (characters.length > max) value = `${characters.slice(0, max).join("")}…`;
  if (value === "") return "(empty)";
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

function listed(items, render = inert) {
  if (items.length === 0) return "none";
  const shown = items.slice(0, MAX_LISTED_ITEMS).map((item) => render(item));
  if (items.length > shown.length) shown.push(`and ${items.length - shown.length} more`);
  return shown.join(", ");
}

/** What the engine's `compare` said, in a shape this module can trust, or null. */
export function normalizeComparison(raw) {
  if (!isObject(raw) || typeof raw.eligible !== "boolean") return null;
  const lists = ["reasons", "inherited", "changed", "new_files", "removed"];
  if (lists.some((name) => raw[name] !== undefined && !Array.isArray(raw[name]))) return null;
  const added = Array.isArray(raw.added) ? raw.added.filter((item) => isObject(item) && typeof item.group === "string" && typeof item.item === "string") : [];
  return {
    eligible: raw.eligible,
    reasons: strings(raw.reasons),
    inherited: strings(raw.inherited),
    changed: strings(raw.changed),
    new_files: strings(raw.new_files),
    removed: strings(raw.removed),
    added,
  };
}

const findingKey = (finding) => `${finding.code}\u0000${finding.message}`;

/** Findings above `info`, by file path (`null` for the ones that are not about a file of the archive). */
function findingsByFile(report, knownPaths) {
  const byFile = new Map();
  for (const finding of report.findings) {
    const path = typeof finding.file === "string" && knownPaths?.has(finding.file) ? finding.file : null;
    if (!byFile.has(path)) byFile.set(path, []);
    byFile.get(path).push(finding);
  }
  return byFile;
}

/**
 * What changed between the published version and this one, from the per-file records of the two scans. Null when
 * either scan has no per-file records (a record made before the engine wrote them), because then nothing can be
 * said about files.
 */
export function diffFiles(record, baselineRecord) {
  const files = record?.report?.files;
  const baseFiles = baselineRecord?.report?.files;
  if (!Array.isArray(files) || !Array.isArray(baseFiles) || files.length === 0 || baseFiles.length === 0) return null;
  const before = new Map(baseFiles.map((file) => [file.path, file]));
  const after = new Map(files.map((file) => [file.path, file]));
  const diff = { changed: [], added: [], removed: [], inherited: [] };
  for (const [path, file] of after) {
    const old = before.get(path);
    if (!old) diff.added.push(path);
    else if (old.sha256 === file.sha256) diff.inherited.push(path);
    else diff.changed.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) diff.removed.push(path);
  for (const list of Object.values(diff)) list.sort();
  return diff;
}

const sameSet = (left, right) => left.length === right.length && left.every((item) => right.includes(item));

/**
 * Whether the submission only raises the version: the engine's compare says eligible, nothing was added, the files
 * that differ are the manifest and `package.json` and nothing else, and the engine's lists say the same as the two
 * records. The owner's decision of 2026-12-08: code changes are reviewed by a person; only this one is labelled.
 *
 * @returns `{versionOnly, why}` where `why` is a sentence about the outcome (object)
 */
export function versionBumpOnly({ record, baselineRecord, comparison }) {
  const diff = diffFiles(record, baselineRecord);
  if (!comparison) return { versionOnly: false, why: "the automatic-path check was not run" };
  if (!comparison.eligible) return { versionOnly: false, why: "the automatic-path check does not accept this update" };
  if (!diff) return { versionOnly: false, why: "the scan has no per-file records to confirm it" };
  if (record.report.verdict === "reject" || comparison.added.length > 0 || record.report.permissions_added?.length > 0) return { versionOnly: false, why: "the update adds capabilities" };
  if (diff.added.length > 0 || diff.removed.length > 0) return { versionOnly: false, why: "files were added or removed" };
  if (!diff.changed.includes(MANIFEST_FILE_NAME) || diff.changed.some((path) => path !== MANIFEST_FILE_NAME && path !== PACKAGE_JSON)) {
    return { versionOnly: false, why: "files other than the manifest and package.json changed, so a person reads the code change" };
  }
  if (!sameSet(comparison.changed, diff.changed) || comparison.new_files.length > 0 || comparison.removed.length > 0) {
    return { versionOnly: false, why: "the automatic-path check and the file records disagree" };
  }
  return { versionOnly: true, why: "only the manifest (and package.json) changed, and the check accepts it" };
}

const GROUP_TITLES = [
  ["capabilities", ["manifest", "exec", "observed"]],
  ["domains", ["domain"]],
  ["commands", ["command"]],
  ["dependencies", ["dependency"]],
];

function addedBy(added) {
  const known = new Set(GROUP_TITLES.flatMap(([, groups]) => groups));
  const result = new Map(GROUP_TITLES.map(([title]) => [title, []]));
  for (const item of added) {
    const entry = GROUP_TITLES.find(([, groups]) => groups.includes(item.group));
    if (entry) result.get(entry[0]).push(item.group === "manifest" || item.group === "exec" ? `${item.group}: ${item.item}` : item.item);
    else if (!known.has(item.group)) result.get("capabilities").push(`${item.group}: ${item.item}`);
  }
  return result;
}

/** What the plugin can do, for a first submission. */
function capabilityLines(report) {
  const capabilities = isObject(report.capabilities) ? report.capabilities : {};
  const manifest = isObject(capabilities.manifest) ? capabilities.manifest : {};
  const dependencies = isObject(capabilities.dependencies) && isObject(capabilities.dependencies.direct) ? Object.keys(capabilities.dependencies.direct).sort() : [];
  return [
    `- Declared: network ${manifest.network === true}, secrets ${manifest.secrets === true}, env ${listed(strings(manifest.env))}`,
    `- Seen in the code: ${listed(strings(capabilities.observed))}`,
    `- Domains named: ${listed(strings(capabilities.domains))}`,
    `- Programs started: ${listed(strings(capabilities.commands))}`,
    `- Direct dependencies: ${listed(dependencies)}`,
  ];
}

function findingLine(finding) {
  const place = typeof finding.file === "string" ? `${inert(finding.file, 100)}${Number.isInteger(finding.line) ? `, line ${finding.line}` : ""}` : "the archive as a whole";
  return `- **${finding.class}** ${inert(finding.code, 60)} in ${place}: ${inert(finding.message)}`;
}

function count(findings, className) {
  return findings.filter((finding) => finding.class === className).length;
}

/**
 * The report as markdown.
 *
 * @param input.record - The checked scan record of this submission (object)
 * @param input.baselineRecord - The checked scan record of the last published version, or null (object|null)
 * @param input.baselineVersion - Its version, when known (string|null)
 * @param input.baselineProblem - Why there is no baseline record although there is a published version (string|null)
 * @param input.comparison - Output of the engine's compare, normalised, or null (object|null)
 * @returns `{markdown, labels}` (object)
 */
export function renderScanReport({ record, baselineRecord = null, baselineVersion = null, baselineProblem = null, comparison = null }) {
  const report = record.report;
  const findings = report.findings;
  const hasPublished = Boolean(baselineRecord) || Boolean(baselineProblem);
  const update = versionBumpOnly({ record, baselineRecord, comparison });
  const diff = diffFiles(record, baselineRecord);
  const out = [];

  const kind = !hasPublished ? "First submission of this plugin"
    : `Update${baselineVersion ? ` from ${baselineVersion}` : ""}${typeof report.version === "string" ? ` to ${report.version}` : ""}`;
  out.push("## Scan report", "");
  out.push(`**Verdict: ${report.verdict}** · ${inert(kind, 80)} · ruleset ${inert(report.ruleset, 40)} · scanned ${inert(record.scanned_at, 40)}`, "");
  out.push(`${count(findings, "block")} block, ${count(findings, "review")} review, ${count(findings, "info")} info findings. The scan reads the files and never runs the plugin, so clean is not a guarantee.`, "");
  if (update.versionOnly) {
    out.push(`> **Version bump only.** ${update.why}. Labelled \`${VERSION_BUMP_LABEL}\`. It is still a draft for a person to merge; nothing publishes it by itself.`, "");
  } else if (hasPublished && comparison?.eligible && !update.versionOnly) {
    out.push(`> The automatic-path check accepts this update, but it is not labelled a version bump: ${update.why}.`, "");
  }

  if (!hasPublished) {
    out.push("### What it can do", "", ...capabilityLines(report), "");
  } else if (baselineRecord && report.baseline_compared === true) {
    const added = addedBy(Array.isArray(report.permissions_added) ? report.permissions_added.filter((item) => isObject(item) && typeof item.group === "string" && typeof item.item === "string") : []);
    const total = [...added.values()].reduce((sum, list) => sum + list.length, 0);
    out.push(`### Added since ${baselineVersion ? inert(baselineVersion, 40) : "the published version"}`, "");
    if (total === 0) out.push("Nothing: no new capability, domain, program or dependency.", "");
    else {
      for (const [title, items] of added) out.push(`- ${title[0].toUpperCase()}${title.slice(1)}: ${listed(items)}`);
      out.push("");
    }
  } else {
    out.push("### What it can do", "", `The scan did not compare with the published version${baselineProblem ? ` (${baselineProblem})` : ""}, so nothing is shown as added.`, "", ...capabilityLines(report), "");
  }

  if (!hasPublished) {
    out.push(...firstSubmissionFindings(findings));
  } else if (diff) {
    out.push(...updateFileSections({ record, baselineRecord, diff, baselineVersion }));
  } else {
    const why = !baselineRecord ? (baselineProblem ?? "there is no scan record of the published version")
      : "the scan records do not hold the per-file data, so the files that changed cannot be told apart";
    out.push(`### Findings`, "", `Which files changed is not shown: ${why}. Read the source in the commit.`, "");
    out.push(...listFindings(findings.filter((finding) => finding.class !== "info")));
  }

  let markdown = out.join("\n").trimEnd();
  if (markdown.length > MAX_REPORT_CHARS) markdown = `${markdown.slice(0, MAX_REPORT_CHARS)}\n\n(the report was cut: it is longer than a pull request body can hold; run \`graphrt plugin check\` on the upload for the rest)`;
  return { markdown: `${markdown}\n`, labels: update.versionOnly ? [VERSION_BUMP_LABEL] : [] };
}

function listFindings(findings) {
  if (findings.length === 0) return ["No findings above info.", ""];
  const lines = findings.slice(0, MAX_LISTED_FINDINGS).map(findingLine);
  if (findings.length > MAX_LISTED_FINDINGS) lines.push(`- and ${findings.length - MAX_LISTED_FINDINGS} more`);
  return [...lines, ""];
}

function firstSubmissionFindings(findings) {
  const above = findings.filter((finding) => finding.class !== "info");
  return ["### Findings (all new: there is no published version)", "", ...listFindings(above)];
}

/** The sections of an update: files that changed, are new or removed with their new findings, then the inherited ones. */
function updateFileSections({ record, baselineRecord, diff }) {
  const out = [];
  const files = record.report.findings;
  const known = new Set(record.report.files.map((file) => file.path));
  const baseKnown = new Set(baselineRecord.report.files.map((file) => file.path));
  const now = findingsByFile(record.report, known);
  const before = findingsByFile(baselineRecord.report, baseKnown);
  const keysBefore = (path) => new Set((before.get(path) ?? []).map(findingKey));
  const isNew = (path, finding) => finding.class !== "info" && !keysBefore(path).has(findingKey(finding));

  const touched = [...diff.changed.map((path) => ["changed", path]), ...diff.added.map((path) => ["new", path]), ...diff.removed.map((path) => ["removed", path])];
  out.push(`### Files that differ (${diff.changed.length} changed, ${diff.added.length} new, ${diff.removed.length} removed, ${diff.inherited.length} unchanged)`, "");
  if (touched.length === 0) out.push("No file differs from the published version.", "");
  for (const [what, path] of touched.slice(0, MAX_LISTED_FILES)) {
    const newFindings = what === "removed" ? [] : (now.get(path) ?? []).filter((finding) => isNew(path, finding));
    out.push(`- ${what} ${inert(path, 100)}`);
    for (const finding of newFindings.slice(0, 10)) out.push(`  - **${finding.class}** ${inert(finding.code, 60)}${Number.isInteger(finding.line) ? `, line ${finding.line}` : ""}: ${inert(finding.message)}`);
    if (newFindings.length > 10) out.push(`  - and ${newFindings.length - 10} more in this file`);
  }
  if (touched.length > MAX_LISTED_FILES) out.push(`- and ${touched.length - MAX_LISTED_FILES} more files`);
  out.push("");

  const generalBefore = new Set((before.get(null) ?? []).map(findingKey));
  const newGeneral = (now.get(null) ?? []).filter((finding) => finding.class !== "info" && !generalBefore.has(findingKey(finding)));
  if (newGeneral.length > 0) {
    out.push("### New findings that are not about one file", "", ...listFindings(newGeneral));
  }

  const inheritedFindings = files.filter((finding) => {
    if (finding.class === "info") return false;
    const path = typeof finding.file === "string" && known.has(finding.file) ? finding.file : null;
    if (path === null) return generalBefore.has(findingKey(finding));
    return diff.inherited.includes(path) || !isNew(path, finding);
  });
  out.push("<details>", `<summary>${inheritedFindings.length} finding${inheritedFindings.length === 1 ? "" : "s"} inherited from the published version (not new in this update)</summary>`, "");
  out.push(...(inheritedFindings.length === 0 ? ["None.", ""] : listFindings(inheritedFindings)));
  out.push("</details>", "");
  return out;
}
