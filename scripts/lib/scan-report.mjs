/**
 * The scan report in the body of a review pull request (docs/plans/marketplace-publish-security.md, phase 1 and 14.1).
 * It is made from the scan record of the submission alone: the scanner computes the engine's `compare` against the last
 * published version and writes it into the record (scan-compare.mjs reads it; without it the report has no per-file
 * section and there is no label). The reviewer is one person who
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

const count = (findings, className) => findings.filter((finding) => finding.class === className).length;

function listFindings(findings) {
  if (findings.length === 0) return ["No findings above info.", ""];
  const lines = findings.slice(0, MAX_LISTED_FINDINGS).map(findingLine);
  if (findings.length > MAX_LISTED_FINDINGS) lines.push(`- and ${findings.length - MAX_LISTED_FINDINGS} more`);
  return [...lines, ""];
}

/**
 * Whether the submission only raises the version, for the label: the comparison in the scan record says eligible, it
 * lists no file that differs in anything but `version`, no new or removed file and nothing added, the manifest is among
 * the files that changed, and the scan was complete. The owner's decision of 2026-12-08: code changes are read by a
 * person; only this one is labelled, and the label publishes nothing.
 *
 * @returns `{versionOnly, why}` (object)
 */
export function versionBumpOnly({ record, comparison, incomplete = [] }) {
  if (!comparison) return { versionOnly: false, why: "the scan record has no comparison with the published version" };
  if (incomplete.length > 0) return { versionOnly: false, why: "the scan is incomplete" };
  if (!comparison.eligible || comparison.reasons.length > 0) return { versionOnly: false, why: "the comparison does not accept this update" };
  if (record.report.verdict === "reject") return { versionOnly: false, why: "the scan rejected this archive" };
  if (comparison.changed.length > 0 || comparison.new_files.length > 0 || comparison.removed.length > 0) return { versionOnly: false, why: "files other than the version number changed, so a person reads them" };
  if (comparison.added.length > 0 || (record.report.permissions_added?.length ?? 0) > 0) return { versionOnly: false, why: "the update adds capabilities" };
  if (!comparison.version_only.includes(MANIFEST_FILE_NAME)) return { versionOnly: false, why: "the manifest's version did not change" };
  return { versionOnly: true, why: "only version numbers differ from the published version" };
}

/**
 * The report as markdown.
 *
 * @param input.record - The checked scan record of this submission (object)
 * @param input.incomplete - Fixed sentences about why the scan is incomplete, empty when it is complete (string[])
 * @param input.baseline - The last published version `{version, sha256}`, or null for a first submission (object|null)
 * @param input.comparison - The comparison read from the scan record (scan-compare.mjs), or null (object|null)
 * @returns `{markdown, labels}` (object)
 */
export function renderScanReport({ record, incomplete = [], baseline = null, comparison = null }) {
  const report = record.report;
  const findings = report.findings;
  const update = versionBumpOnly({ record, comparison, incomplete });
  const out = ["## Scan report", ""];

  if (incomplete.length > 0) {
    out.push(`> **The scan is incomplete, so a person has to read everything.** ${incomplete.join("; ")}. The verdict and the lists below show only what was read, and there is no \`${VERSION_BUMP_LABEL}\` label.`, "");
  }
  const baselineVersion = baseline?.version ?? null;
  const kind = !baseline ? "First submission of this plugin"
    : `Update${baselineVersion ? ` from ${baselineVersion}` : ""}${typeof report.version === "string" ? ` to ${report.version}` : ""}`;
  out.push(`**Verdict: ${report.verdict}** · ${inert(kind, 80)} · ruleset ${inert(report.ruleset, 40)} · scanned ${inert(record.scanned_at, 40)}`, "");
  out.push(`${count(findings, "block")} block, ${count(findings, "review")} review, ${count(findings, "info")} info findings. The scan reads the files and never runs the plugin, so clean is not a guarantee.`, "");
  if (update.versionOnly) {
    out.push(`> **Version bump only.** ${update.why}. Labelled \`${VERSION_BUMP_LABEL}\`. It is still a draft for a person to merge; nothing publishes it by itself.`, "");
  }

  if (!baseline) {
    out.push("### What it can do", "", ...capabilityLines(report), "");
    out.push("### Findings (all new: there is no published version)", "", ...listFindings(findings.filter((finding) => finding.class !== "info")));
  } else {
    const added = comparison ? comparison.added : (report.baseline_compared === true && Array.isArray(report.permissions_added) ? report.permissions_added.filter((item) => isObject(item) && typeof item.group === "string" && typeof item.item === "string") : null);
    if (added) {
      const groups = addedBy(added);
      const total = [...groups.values()].reduce((sum, list) => sum + list.length, 0);
      out.push(`### Added since ${baselineVersion ? inert(baselineVersion, 40) : "the published version"}`, "");
      if (total === 0) out.push("Nothing: no new capability, domain, program or dependency.", "");
      else {
        for (const [title, items] of groups) out.push(`- ${title[0].toUpperCase()}${title.slice(1)}: ${listed(items)}`);
        out.push("");
      }
    } else {
      out.push("### What it can do", "", "The scan did not compare with the published version, so nothing is shown as added.", "", ...capabilityLines(report), "");
    }
    if (comparison) out.push(...updateSections(comparison));
    else {
      out.push("### Findings", "", "Which files changed is not shown: the scan record has no comparison with the published version. Read the source in the commit.", "");
      out.push(...listFindings(findings.filter((finding) => finding.class !== "info")));
    }
  }

  let markdown = out.join("\n").trimEnd();
  if (markdown.length > MAX_REPORT_CHARS) markdown = `${markdown.slice(0, MAX_REPORT_CHARS)}\n\n(the report was cut: it is longer than a pull request body can hold; run \`graphrt plugin check\` on the upload for the rest)`;
  return { markdown: `${markdown}\n`, labels: update.versionOnly ? [VERSION_BUMP_LABEL] : [] };
}

/** Files that differ with their new findings, then the findings inherited from the published version, closed. */
function updateSections(comparison) {
  const out = [];
  const newBy = new Map(comparison.findings_new.map((entry) => [entry.path, entry.findings]));
  const touched = [...comparison.changed.map((path) => ["changed", path]), ...comparison.new_files.map((path) => ["new", path]), ...comparison.removed.map((path) => ["removed", path])];
  out.push(`### Files that differ (${comparison.changed.length} changed, ${comparison.new_files.length} new, ${comparison.removed.length} removed, ${comparison.version_only.length} with a new version number only, ${comparison.inherited.length} identical)`, "");
  if (touched.length === 0) out.push("No file differs from the published version except for version numbers.", "");
  for (const [what, path] of touched.slice(0, MAX_LISTED_FILES)) {
    out.push(`- ${what} ${inert(path, 100)}`);
    const fresh = newBy.get(path) ?? [];
    for (const finding of fresh.slice(0, 10)) out.push(`  - **${finding.class}** ${inert(finding.code, 60)}${Number.isInteger(finding.line) ? `, line ${finding.line}` : ""}: ${inert(finding.message)}`);
    if (fresh.length > 10) out.push(`  - and ${fresh.length - 10} more in this file`);
  }
  if (touched.length > MAX_LISTED_FILES) out.push(`- and ${touched.length - MAX_LISTED_FILES} more files`);
  if (comparison.version_only.length > 0) out.push(`- version number only: ${listed(comparison.version_only)}`);
  out.push("");
  const general = (newBy.get(null) ?? []).concat(comparison.findings_new.filter((entry) => entry.path !== null && !touched.some(([, path]) => path === entry.path)).flatMap((entry) => entry.findings));
  if (general.length > 0) out.push("### New findings in files that did not change or that are not about one file", "", ...listFindings(general));
  const inherited = comparison.findings_inherited.flatMap((entry) => entry.findings);
  out.push("<details>", `<summary>${inherited.length} finding${inherited.length === 1 ? "" : "s"} inherited from the published version (not new in this update)</summary>`, "");
  out.push(...(inherited.length === 0 ? ["None.", ""] : listFindings(inherited)));
  out.push("</details>", "");
  return out;
}
