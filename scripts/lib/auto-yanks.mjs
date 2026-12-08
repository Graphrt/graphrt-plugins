/**
 * `marketplace-auto-yanks.json`: the yanks that the automatic path adds (docs/plans/marketplace-auto-yank.md). It is a file of its own,
 * add-only and outside CODEOWNERS, so that a pull request of the yank App can merge without a person while `marketplace-state.json`
 * stays under review. What may be in it is held three times: by the check `auto-yank-verify` (it recomputes the evidence), by this
 * code, which the job that holds the signing key runs, and by `findStateShapeProblems` for the human file.
 *
 * ```json
 * {"schema": 1, "plugins": {"acme-crm": {"1.2.0": "security:malware: osv MAL-2026-1234 in left-padd@1.0.1"}}}
 * ```
 *
 * The reason is built from a template and nothing else (`autoYankReason`); an entry whose reason is not exactly that shape is **ignored**
 * with an error annotation, never thrown on: a bad entry must not stop the head from being signed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

export const AUTO_YANKS_FILE_NAME = "marketplace-auto-yanks.json";
export const AUTO_YANKS_PATH = join(REPO_ROOT, AUTO_YANKS_FILE_NAME);
export const SUPPRESSIONS_FILE_NAME = "yank-suppressions.json";
export const AUTO_YANKS_SCHEMA = 1;
export const MALWARE_PREFIX = "security:malware: ";
export const OTHER_PREFIX = "security:other: ";

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ADVISORY_ID = /^MAL-[A-Za-z0-9-]{1,40}$/;
/** An npm name (scope included) and an exact version, nothing else: `left-padd@1.0.1`, `@acme/tool@2.0.0-rc.1`. */
const PACKAGE_SPEC = /^(?:@[A-Za-z0-9._~-]{1,100}\/)?[A-Za-z0-9._~-]{1,100}@[A-Za-z0-9.+_-]{1,64}$/;
const REASON = /^security:malware: osv (MAL-[A-Za-z0-9-]{1,40}) in ((?:@[A-Za-z0-9._~-]{1,100}\/)?[A-Za-z0-9._~-]{1,100}@[A-Za-z0-9.+_-]{1,64})(?: \(\+([0-9]{1,5}) more\))?$/;

/**
 * The reason of an automatic yank, from a template: the first advisory and package (sorted) and how many more there are.
 * Nothing of OSV's text, of the plugin or of the request goes into it.
 *
 * @param evidence - `[{id, package}]`, at least one (object[])
 * @returns The reason (string)
 * @throws Error - When an id or a package is not of the allowed shape
 */
export function autoYankReason(evidence) {
  const pairs = [...evidence].sort((left, right) => (left.id + left.package < right.id + right.package ? -1 : 1));
  for (const { id, package: spec } of pairs) {
    if (!ADVISORY_ID.test(id) || !PACKAGE_SPEC.test(spec)) throw new Error("an advisory id or a package is not of the allowed shape");
  }
  if (pairs.length === 0) throw new Error("a yank needs evidence");
  const more = pairs.length - 1;
  return `${MALWARE_PREFIX}osv ${pairs[0].id} in ${pairs[0].package}${more > 0 ? ` (+${more} more)` : ""}`;
}

/** The advisory id and the package of a template reason, or null when the reason is not exactly the template's shape. */
export function parseAutoYankReason(reason) {
  const match = typeof reason === "string" ? REASON.exec(reason) : null;
  return match ? { id: match[1], package: match[2], more: Number(match[3] ?? 0) } : null;
}

/** Whether a yank reason is of the malware class (the exact prefix, nothing before it). */
export function isMalwareReason(reason) {
  return typeof reason === "string" && reason.startsWith(MALWARE_PREFIX);
}

/**
 * The grammar of a `security:` reason in the human file: exactly one of the two classes, with text after it. A reason that does not start
 * with `security:` is an ordinary yank and has no rule here.
 *
 * @returns A sentence, or null when the reason is fine (string|null)
 */
export function securityReasonProblem(reason) {
  if (typeof reason !== "string" || !reason.startsWith("security:")) return null;
  if ((reason.startsWith(MALWARE_PREFIX) && reason.length > MALWARE_PREFIX.length) || (reason.startsWith(OTHER_PREFIX) && reason.length > OTHER_PREFIX.length)) return null;
  return "a reason that starts with `security:` has to start with `security:malware: ` or `security:other: ` and say something after it";
}

/** Most entries the reader takes; the rest are ignored with one sentence. 200 a day is the limit of the path, so this is 5 days of it. */
export const MAX_AUTO_YANK_ENTRIES = 1000;
const MAX_ANNOTATIONS = 5;

/**
 * Checks a parsed `marketplace-auto-yanks.json` entry by entry. Names are plain keys of objects without a prototype (`constructor` and
 * `__proto__` are names like any other), an entry for a first-party plugin is ignored (the check refuses it in a pull request, and this
 * reader, which the job that holds the key runs, does too: a yank of an official plugin is a person's pull request), and at most
 * MAX_AUTO_YANK_ENTRIES are taken. What is ignored is summarised: a few sentences and a count, not one line per entry.
 *
 * @param officialNames - Names of the first-party plugins (Set<string>)
 * @returns `{plugins, ignored}`: the entries that are well formed (`{name: {version: reason}}`) and sentences for what is not (object)
 */
export function checkAutoYanks(parsed, { officialNames = new Set(), maxEntries = MAX_AUTO_YANK_ENTRIES } = {}) {
  const ignored = [];
  const plugins = Object.create(null);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== AUTO_YANKS_SCHEMA || parsed.plugins === null || typeof parsed.plugins !== "object" || Array.isArray(parsed.plugins)) {
    return { plugins, ignored: [`${AUTO_YANKS_FILE_NAME} is not {"schema": ${AUTO_YANKS_SCHEMA}, "plugins": {...}}: all of it is ignored`] };
  }
  for (const key of Object.keys(parsed)) if (key !== "schema" && key !== "plugins" && key !== "$comment") ignored.push(`${AUTO_YANKS_FILE_NAME}: unknown key \`${key.slice(0, 40)}\` ignored`);
  let taken = 0;
  let skipped = 0;
  const notes = [];
  const skip = (sentence) => {
    skipped += 1;
    if (notes.length < MAX_ANNOTATIONS) notes.push(sentence);
  };
  for (const [name, versions] of Object.entries(parsed.plugins)) {
    if (!PLUGIN_NAME.test(name) || versions === null || typeof versions !== "object" || Array.isArray(versions)) {
      skip(`${AUTO_YANKS_FILE_NAME}: \`${name.slice(0, 40)}\` is not a plugin name with versions: ignored`);
      continue;
    }
    if (officialNames.has(name)) {
      skip(`${AUTO_YANKS_FILE_NAME}: ${name} is a first-party plugin, which this path never yanks: ignored`);
      continue;
    }
    for (const [version, reason] of Object.entries(versions)) {
      if (!SEMVER.test(version) || parseAutoYankReason(reason) === null) {
        skip(`${AUTO_YANKS_FILE_NAME}: ${name.slice(0, 40)}@${version.slice(0, 40)} is not a version with a template reason: ignored`);
        continue;
      }
      if (taken >= maxEntries) {
        skip(`${AUTO_YANKS_FILE_NAME}: more than ${maxEntries} entries: the rest are ignored`);
        continue;
      }
      if (!Object.hasOwn(plugins, name)) plugins[name] = Object.create(null);
      plugins[name][version] = reason;
      taken += 1;
    }
  }
  ignored.push(...notes);
  if (skipped > notes.length) ignored.push(`${AUTO_YANKS_FILE_NAME}: ${skipped - notes.length} more entries ignored`);
  return { plugins, ignored };
}

/**
 * Reads `marketplace-auto-yanks.json`. A file that does not exist is empty; one that is not JSON is ignored whole, with an error: the
 * release goes on without it (a yank that is not read is a yank that does not happen, never a head that is not signed). A byte order
 * mark in front of the JSON is dropped.
 *
 * @returns `{plugins, ignored}` (object)
 */
export function readAutoYanks(filePath = AUTO_YANKS_PATH, options = {}) {
  if (!existsSync(filePath)) return { plugins: Object.create(null), ignored: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return { plugins: Object.create(null), ignored: [`${AUTO_YANKS_FILE_NAME} is not JSON: all of it is ignored`] };
  }
  return checkAutoYanks(parsed, options);
}

/** Reports what a reader ignored: to the log, and as an error annotation in a workflow run. */
export function reportIgnored(ignored, log = console.error) {
  for (const sentence of ignored) {
    log(sentence);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=${AUTO_YANKS_FILE_NAME}::${sentence.replace(/[\r\n%:]/g, " ")}`);
  }
}
