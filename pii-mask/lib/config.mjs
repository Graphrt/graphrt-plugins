/**
 * Settings of the masking: which built-in detectors run, what to leave alone, the fields, terms and patterns a person
 * adds. They come from the node itself, from a YAML file next to the workflow, or both (the node wins).
 */
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { BUILTIN_TYPES, TYPE_NAME_PATTERN, compileUserPattern } from "./detectors.mjs";
import { invalidInput } from "./errors.mjs";

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ENTRIES = 2000;
const KNOWN_KEYS = new Set(["detect", "allow", "fields", "terms", "patterns"]);

const typeName = (value, label) => {
  const name = String(value).trim().toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!TYPE_NAME_PATTERN.test(name)) throw invalidInput(`${label} must become a name of letters, digits and _ (at most 24, starting with a letter)`);
  return name;
};

function stringList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) throw invalidInput(`\`${label}\` must be a list of texts`);
  if (value.length > MAX_ENTRIES) throw invalidInput(`\`${label}\` has more than ${MAX_ENTRIES} entries`);
  return value;
}

function parseFields(value) {
  if (value === undefined || value === null) return {};
  const entries = Array.isArray(value) ? value.map((key) => [key, undefined]) : Object.entries(value);
  if (!Array.isArray(value) && (typeof value !== "object")) throw invalidInput("`fields` must be a list of field names or a map of field name to type");
  if (entries.length > MAX_ENTRIES) throw invalidInput(`\`fields\` has more than ${MAX_ENTRIES} entries`);
  const fields = {};
  for (const [key, type] of entries) {
    if (typeof key !== "string" || key === "") throw invalidInput("every entry of `fields` needs a field name");
    fields[key.toLowerCase()] = typeName(type ?? key, `The type of field \`${key}\``);
  }
  return fields;
}

function parseTerms(value) {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value)) throw invalidInput("`terms` must be a map of type to a list of texts, e.g. `PERSON: [Budi Santoso]`");
  const terms = [];
  for (const [type, values] of Object.entries(value)) {
    for (const text of stringList(values, `terms.${type}`)) terms.push({ type: typeName(type, `The type \`${type}\` in \`terms\``), value: text });
  }
  if (terms.length > MAX_ENTRIES) throw invalidInput(`\`terms\` has more than ${MAX_ENTRIES} entries`);
  return terms;
}

function parsePatterns(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) throw invalidInput(`\`patterns\` must be a list of at most ${MAX_ENTRIES} entries like {name, regex}`);
  return value.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || typeof entry.name !== "string" || typeof entry.regex !== "string") throw invalidInput(`\`patterns[${index}]\` needs a \`name\` and a \`regex\``);
    const pattern = { name: typeName(entry.name, `\`patterns[${index}].name\``), regex: entry.regex, flags: entry.flags };
    compileUserPattern(pattern.regex, pattern.flags, pattern.name);
    return pattern;
  });
}

function parseDetect(value) {
  if (value === undefined || value === null) return [...BUILTIN_TYPES];
  const list = stringList(value, "detect").map((name) => name.toLowerCase());
  const unknown = list.filter((name) => !BUILTIN_TYPES.includes(name));
  if (unknown.length > 0) throw invalidInput(`\`detect\` knows ${BUILTIN_TYPES.join(", ")}; not: ${unknown.join(", ")}`);
  return list;
}

/**
 * Validates settings and fills the defaults.
 *
 * @param raw - `{detect?, allow?, fields?, terms?, patterns?}` (object)
 * @returns `{detect, allow, fields, terms, patterns}` (object)
 * @throws PluginError kind `invalid_input` - With the name of the part that is wrong
 */
export function parseSettings(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalidInput("The settings must be a map (detect, allow, fields, terms, patterns)");
  const unknown = Object.keys(raw).filter((key) => !KNOWN_KEYS.has(key));
  if (unknown.length > 0) throw invalidInput(`Unknown setting: ${unknown.join(", ")}. Known: ${[...KNOWN_KEYS].join(", ")}`);
  return {
    detect: parseDetect(raw.detect),
    allow: stringList(raw.allow, "allow"),
    fields: parseFields(raw.fields),
    terms: parseTerms(raw.terms),
    patterns: parsePatterns(raw.patterns),
  };
}

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);

/**
 * Reads a YAML settings file. Only a file inside the workflow's folder or a folder named in `PII_MASK_CONFIG_DIRS`
 * is read, after links are resolved, and only a plain `.yaml` / `.yml` file of at most 64 KiB.
 *
 * @param filePath - Path, relative to the workflow's folder (string)
 * @param context - `{workflowDir, environment}` (object)
 * @returns The parsed content (object)
 * @throws PluginError kind `invalid_input` - When the file is outside the allowed folders, too large or not valid YAML
 */
export async function readSettingsFile(filePath, { workflowDir, environment }) {
  if (!/\.ya?ml$/i.test(filePath)) throw invalidInput("`config_file` must be a .yaml or .yml file");
  const base = workflowDir ?? process.cwd();
  const allowedRoots = [base, ...(environment.PII_MASK_CONFIG_DIRS ?? "").split(",").map((part) => part.trim()).filter(Boolean)];
  let resolved;
  try {
    resolved = await realpath(path.resolve(base, filePath));
  } catch {
    throw invalidInput(`\`config_file\` ${JSON.stringify(filePath)} was not found (looked relative to the workflow's folder)`);
  }
  const roots = await Promise.all(allowedRoots.map((root) => realpath(root).catch(() => null)));
  if (!roots.some((root) => root !== null && inside(resolved, root))) throw invalidInput("`config_file` must be inside the workflow's folder or a folder listed in PII_MASK_CONFIG_DIRS");
  const info = await stat(resolved);
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) throw invalidInput(`\`config_file\` must be a plain file of at most ${MAX_CONFIG_BYTES / 1024} KiB`);
  try {
    return parseYaml(await readFile(resolved, "utf8")) ?? {};
  } catch {
    throw invalidInput("`config_file` is not valid YAML");
  }
}

/**
 * Builds the settings of one call from the file (when given) and the node's own keys; the node's keys win, per key.
 *
 * @param args - The node's arguments (object)
 * @param context - `{workflowDir, environment}` (object)
 * @returns Validated settings (object)
 */
export async function settingsFor(args, context) {
  const fromFile = args.config_file ? await readSettingsFile(args.config_file, context) : {};
  if (typeof fromFile !== "object" || fromFile === null || Array.isArray(fromFile)) throw invalidInput("`config_file` must hold a map (detect, allow, fields, terms, patterns)");
  const own = Object.fromEntries([...KNOWN_KEYS].filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
  return parseSettings({ ...fromFile, ...own });
}
