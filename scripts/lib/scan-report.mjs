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
const MAX_ITEM_TEXT = 80;
const MAX_LISTED_FINDINGS = 40;
const MAX_LISTED_FILES = 40;
const MAX_LISTED_ITEMS = 15;
/** The report never goes over this; the rest of a pull request body is bounded by construction and the whole stays under GitHub's 65,536. */
export const MAX_REPORT_CHARS = 40_000;

// Control characters, bidi controls and overrides, zero width and filler characters (Hangul and braille blanks), Unicode tag characters,
// line and paragraph separators, the BOM: nothing a reader (or a model reading the body) cannot see.
const INVISIBLE = new RegExp("[" + ["0000-001f","007f-009f","00ad","034f","061c","115f-1160","180e","200b-200f","2028-202e","2060-206f","2800","3164","feff","ffa0","fff9-fffb","e0000-e007f"].map((range) => range.split("-").map((hex) => "\\u{" + hex + "}").join("-")).join("") + "]", "gu");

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

function listed(items, render = (item) => inert(item, MAX_ITEM_TEXT)) {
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

/** What the plugin can do, for a first submission. Every value goes through `inert`, whatever its type. */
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

/** A section of units (a unit is one whole line or one file with its findings) that is cut between units, never inside one. */
function section({ heading = [], units, footer = [], empty = null }) {
  return { heading, units, footer, empty };
}

/**
 * Puts the top (always whole) and then the sections together up to `maxChars`. A section that does not fit entirely keeps the
 * units that fit and says how many are not shown; its footer (`</details>`) is always written; a section whose heading does not
 * fit is replaced by one line. Nothing is ever cut inside a unit, so no code span or block is left open.
 */
function assemble(top, sections, limit) {
  // Room for the line that says sections are missing, so that line can never push the report over.
  const maxChars = limit - 120;
  const parts = [top.join("\n")];
  let used = parts[0].length;
  let hidden = 0;
  for (const part of sections) {
    const heading = part.heading.join("\n");
    const footer = part.footer.join("\n");
    const noteRoom = 80;
    const fixed = heading.length + footer.length + noteRoom + 3;
    if (used + fixed > maxChars) {
      hidden += 1;
      continue;
    }
    const chunk = [heading];
    let size = used + fixed;
    let shown = 0;
    for (const unit of part.units) {
      if (size + unit.length + 1 > maxChars) break;
      chunk.push(unit);
      size += unit.length + 1;
      shown += 1;
    }
    if (part.units.length === 0 && part.empty) chunk.push(part.empty);
    if (shown < part.units.length) chunk.push(`- and ${part.units.length - shown} more, not shown: the report is longer than a pull request body can hold`);
    if (footer) chunk.push(footer);
    const text = chunk.join("\n");
    parts.push(text);
    used += text.length + 2;
  }
  if (hidden > 0) parts.push(`(${hidden} more section${hidden === 1 ? "" : "s"} not shown: the report is longer than a pull request body can hold)`);
  return `${parts.join("\n\n").trimEnd()}\n`;
}

const findingUnits = (findings) => findings.map(findingLine);

/**
 * Whether the submission only raises the version, for the label. Every condition has to hold: the comparison in the scan record
 * is valid and tied to the published version, the engine says eligible with no reasons, only the manifest (and files that differ
 * in `version` alone) differs, no file is changed, new or removed, the update brings no finding and no capability, the scan is
 * complete and did not reject. The owner's decision of 2026-12-08: code changes are read by a person; the label publishes nothing.
 *
 * @param input.comparison - A valid comparison (checkComparison) or null (object|null)
 * @returns `{versionOnly, why}` (object)
 */
export function versionBumpOnly({ record, comparison, incomplete = [] }) {
  if (!comparison) return { versionOnly: false, why: "there is no valid comparison with the published version" };
  if (incomplete.length > 0) return { versionOnly: false, why: "the scan is incomplete" };
  if (record.report.verdict === "reject" || record.report.findings.some((finding) => finding.class === "block")) return { versionOnly: false, why: "the scan rejected this archive" };
  if (!comparison.eligible || comparison.reasons.length > 0) return { versionOnly: false, why: "the comparison does not accept this update" };
  if (comparison.changed.length > 0 || comparison.new_files.length > 0 || comparison.removed.length > 0) return { versionOnly: false, why: "files other than the version number changed, so a person reads them" };
  if (comparison.findings_new.some((entry) => entry.findings.length > 0)) return { versionOnly: false, why: "the update brings new findings" };
  if (comparison.added.length > 0 || (Array.isArray(record.report.permissions_added) && record.report.permissions_added.length > 0)) return { versionOnly: false, why: "the update adds capabilities" };
  if (!comparison.version_only.includes(MANIFEST_FILE_NAME)) return { versionOnly: false, why: "the manifest's version did not change" };
  return { versionOnly: true, why: "only version numbers differ from the published version" };
}

/**
 * The report as markdown, at most `maxChars` long.
 *
 * @param input.record - The checked scan record of this submission (object)
 * @param input.incomplete - Fixed sentences about why the scan is incomplete, empty when it is complete (string[])
 * @param input.published - The last published version (scan-compare.mjs `publishedBaseline`), or null for a first submission (object|null)
 * @param input.compare - `readComparison(...)`: `{state: "absent"|"invalid"|"ok", comparison?, why?}` (object)
 * @returns `{markdown, labels}` (object)
 */
export function renderScanReport({ record, incomplete = [], published = null, compare = { state: "absent" }, maxChars = MAX_REPORT_CHARS }) {
  const report = record.report;
  const findings = report.findings;
  const comparison = compare.state === "ok" ? compare.comparison : null;
  const update = versionBumpOnly({ record, comparison, incomplete });
  const top = ["## Scan report", ""];

  if (incomplete.length > 0) {
    top.push(`> **The scan is incomplete, so a person has to read everything.** ${incomplete.join("; ")}. The verdict and the lists below show only what was read, and there is no \`${VERSION_BUMP_LABEL}\` label.`, "");
  }
  if (compare.state === "invalid") {
    top.push(`> **The comparison data in the scan record is not valid** (${compare.why}), so it is ignored: there is no per-file section and no \`${VERSION_BUMP_LABEL}\` label. Read the source in the commit.`, "");
  }
  const publishedVersion = published?.version ?? null;
  const kind = !published ? "First submission of this plugin"
    : `Update${publishedVersion ? ` from ${publishedVersion}` : ""}${typeof report.version === "string" ? ` to ${report.version}` : ""}`;
  top.push(`**Verdict: ${report.verdict}** · ${inert(kind, 80)} · ruleset ${inert(report.ruleset, 40)} · scanned ${inert(record.scanned_at, 40)}`, "");
  top.push(`${count(findings, "block")} block, ${count(findings, "review")} review, ${count(findings, "info")} info findings. The scan reads the files and never runs the plugin, so clean is not a guarantee.`, "");
  if (update.versionOnly) {
    top.push(`> **Version bump only.** ${update.why}. Labelled \`${VERSION_BUMP_LABEL}\`. It is still a draft for a person to merge; nothing publishes it by itself.`, "");
  }

  const sections = [];
  const above = findings.filter((finding) => finding.class !== "info");
  if (!published) {
    top.push("### What it can do", "", ...capabilityLines(report), "");
    sections.push(section({ heading: ["### Findings (all new: there is no published version)", ""], units: findingUnits(above), empty: "No findings above info." }));
  } else {
    const added = comparison ? comparison.added : (report.baseline_compared === true && Array.isArray(report.permissions_added) ? report.permissions_added.filter((item) => isObject(item) && typeof item.group === "string" && typeof item.item === "string") : null);
    if (added) {
      const groups = addedBy(added);
      const total = [...groups.values()].reduce((sum, list) => sum + list.length, 0);
      top.push(`### Added since ${publishedVersion ? inert(publishedVersion, 40) : "the published version"}`, "");
      if (total === 0) top.push("Nothing: no new capability, domain, program or dependency.", "");
      else {
        for (const [title, items] of groups) top.push(`- ${title[0].toUpperCase()}${title.slice(1)}: ${listed(items)}`);
        top.push("");
      }
    } else {
      top.push("### What it can do", "", "The scan did not compare with the published version, so nothing is shown as added.", "", ...capabilityLines(report), "");
    }
    if (comparison) sections.push(...updateSections(comparison));
    else {
      sections.push(section({
        heading: ["### Findings", "", "Which files changed is not shown: the scan record has no usable comparison with the published version. Read the source in the commit.", ""],
        units: findingUnits(above), empty: "No findings above info.",
      }));
    }
  }
  return { markdown: assemble(top, sections, maxChars), labels: update.versionOnly ? [VERSION_BUMP_LABEL] : [] };
}

/** Files that differ with their new findings, new findings elsewhere, then the inherited findings in a closed section. */
function updateSections(comparison) {
  const newBy = new Map();
  for (const entry of comparison.findings_new) newBy.set(entry.path, [...(newBy.get(entry.path) ?? []), ...entry.findings]);
  const touched = [...comparison.changed.map((path) => ["changed", path]), ...comparison.new_files.map((path) => ["new", path]), ...comparison.removed.map((path) => ["removed", path])];
  const touchedPaths = new Set(touched.map(([, path]) => path));
  const units = touched.map(([what, path]) => {
    const fresh = newBy.get(path) ?? [];
    const lines = [`- ${what} ${inert(path, 100)}`];
    for (const finding of fresh.slice(0, 10)) lines.push(`  - **${finding.class}** ${inert(finding.code, 60)}${Number.isInteger(finding.line) ? `, line ${finding.line}` : ""}: ${inert(finding.message)}`);
    if (fresh.length > 10) lines.push(`  - and ${fresh.length - 10} more in this file`);
    return lines.join("\n");
  });
  if (comparison.version_only.length > 0) units.push(`- version number only: ${listed(comparison.version_only)}`);
  const sections = [section({
    heading: [`### Files that differ (${comparison.changed.length} changed, ${comparison.new_files.length} new, ${comparison.removed.length} removed, ${comparison.version_only.length} with a new version number only, ${comparison.inherited.length} identical)`, ""],
    units, empty: "No file differs from the published version except for version numbers.",
  })];
  const elsewhere = [...newBy].filter(([path]) => path === null || !touchedPaths.has(path)).flatMap(([, findings]) => findings);
  if (elsewhere.length > 0) sections.push(section({ heading: ["### New findings in files that did not change or that are not about one file", ""], units: findingUnits(elsewhere) }));
  const inherited = comparison.findings_inherited.flatMap((entry) => entry.findings);
  sections.push(section({
    heading: ["<details>", `<summary>${inherited.length} finding${inherited.length === 1 ? "" : "s"} inherited from the published version (not new in this update)</summary>`, ""],
    units: findingUnits(inherited), empty: "None.", footer: ["", "</details>"],
  }));
  return sections;
}
