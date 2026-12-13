/**
 * Writes a recording as a Graphrt workflow in YAML (pure functions, deterministic output).
 *
 * Every string that came from a page or a person is written as a JSON-quoted scalar (valid YAML), with the
 * characters YAML treats as line breaks escaped, so a name such as `"x"}\n- id: evil` can only ever be text. The
 * file holds node ids, operation names, targets, template references to the `start` inputs, and those inputs'
 * defaults (never the value of a sensitive field).
 */
import { LOGIN_COMMENT_MARK } from "./recorder-steps.mjs";

// DEL, the C1 controls, the Unicode line and paragraph separators and the byte-order mark: YAML may treat them as line breaks.
const YAML_LINE_BREAKS = new RegExp("[\\u007f-\\u009f\\u2028\\u2029\\ufeff]", "g");
const PLAIN_WORD = /^[a-z][a-z0-9-]*$/;
const RESERVED_WORDS = new Set(["true", "false", "yes", "no", "on", "off", "null", "y", "n"]);
const TARGET_KEY_ORDER = ["role", "name", "text", "label", "css", "exact", "has_text", "nth", "within"];

/**
 * Quotes a string as a YAML double-quoted scalar.
 *
 * @param value - Any text (string)
 * @returns The quoted scalar, on one line (string)
 */
export function yamlString(value) {
  return JSON.stringify(String(value)).replace(YAML_LINE_BREAKS, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function plainOrQuoted(value) {
  const text = String(value);
  return PLAIN_WORD.test(text) && !RESERVED_WORDS.has(text) ? text : yamlString(text);
}

function scalar(value) {
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return yamlString(value);
}

function emitTarget(target) {
  const keys = Object.keys(target).sort((left, right) => TARGET_KEY_ORDER.indexOf(left) - TARGET_KEY_ORDER.indexOf(right));
  const parts = keys.map((key) => {
    const value = target[key];
    if (key === "within") return `${key}: ${emitTarget(value)}`;
    if (key === "role") return `${key}: ${plainOrQuoted(value)}`;
    return `${key}: ${scalar(value)}`;
  });
  return `{ ${parts.join(", ")} }`;
}

function flowMap(entries) {
  return `{ ${entries.filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}`).join(", ")} }`;
}

function emitNode(node, profile) {
  const common = [["id", node.id], ["type", `browser-automation.${node.op}`]];
  switch (node.op) {
    case "open":
      return flowMap([...common, ["url", yamlString(node.url)], ["profile", node.profile ? plainOrQuoted(node.profile) : undefined]]);
    case "close":
      return flowMap([...common, ["session", yamlString(node.session)], ["save_profile", profile ? "true" : undefined]]);
    case "wait_for":
      return flowMap([...common, ["session", yamlString(node.session)], ["target", emitTarget(node.target)], ["fallbacks", emitFallbacks(node.fallbacks)], ["state", "visible"]]);
    case "click":
      return flowMap([...common, ["session", yamlString(node.session)], ["target", emitTarget(node.target)], ["fallbacks", emitFallbacks(node.fallbacks)]]);
    case "type":
      return flowMap([
        ...common,
        ["session", yamlString(node.session)],
        ["target", emitTarget(node.target)],
        ["fallbacks", emitFallbacks(node.fallbacks)],
        ["text", yamlString(node.text)],
        ["submit", node.submit ? "true" : undefined],
        ["sensitive", node.sensitive ? "true" : undefined],
      ]);
    case "press":
      return flowMap([...common, ["session", yamlString(node.session)], ["key", yamlString(node.key)], ["target", node.target ? emitTarget(node.target) : undefined], ["fallbacks", emitFallbacks(node.fallbacks)]]);
    case "select":
      return flowMap([
        ...common,
        ["session", yamlString(node.session)],
        ["target", emitTarget(node.target)],
        ["fallbacks", emitFallbacks(node.fallbacks)],
        ["option", node.option === undefined ? undefined : yamlString(node.option)],
        ["checked", node.checked === undefined ? undefined : String(node.checked)],
      ]);
    default:
      throw new Error(`recorder: no YAML form for operation ${node.op}`);
  }
}

function emitFallbacks(fallbacks) {
  return fallbacks && fallbacks.length > 0 ? `[ ${fallbacks.map(emitTarget).join(", ")} ]` : undefined;
}

function emitVariable(variable) {
  const entries = [
    ["variable", variable.variable],
    ["type", variable.sensitive ? "secret" : "text-input"],
    ["required", variable.sensitive ? "true" : "false"],
    ["label", yamlString(variable.label)],
    ["default", variable.sensitive ? undefined : yamlString(variable.default)],
  ];
  return flowMap(entries);
}

/**
 * Makes a workflow name from the name the person gave: lower-case letters, digits and `-`.
 *
 * @param name - Free text (string)
 * @returns A slug of at most 60 characters; `rekaman` when nothing usable is left (string)
 */
export function slugifyName(name) {
  const slug = String(name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug === "" ? "rekaman" : slug;
}

/**
 * Writes the workflow document.
 *
 * @param recording - From buildRecording (after linkRowTextToInputs): `{nodes, variables}` (object)
 * @param options - `{name, profile, recordedOn, hosts}`: the workflow name slug, the saved login or null, the date `YYYY-MM-DD`, the hosts opened (object)
 * @returns The YAML text, ending in a newline (string)
 */
export function emitWorkflow(recording, { name, profile, recordedOn, hosts }) {
  const { nodes, variables } = recording;
  const lines = [
    `# Direkam oleh browser-automation.record_stop pada ${recordedOn}.`,
    `# Edit bebas. Jalankan: graphrt run ${name}.yaml --plugins . (ganti isian dengan --input <nama>=<nilai>)`,
    `# Prasyarat: BROWSER_AUTOMATION_ALLOWED_DOMAINS=${hosts.join(",")}${profile ? `; profil "${profile}" sudah login (browser-automation.login)` : ""}.`,
  ];
  const secrets = variables.filter((variable) => variable.sensitive).map((variable) => variable.variable);
  if (secrets.length > 0) lines.push(`# Isian rahasia tanpa nilai bawaan, berikan saat run: ${secrets.join(", ")}.`);
  lines.push('version: "1"', `name: ${name}`, "graph:", "  nodes:");
  if (variables.length === 0) lines.push("    - { id: start, type: start }");
  else {
    lines.push("    - id: start", "      type: start", "      variables:");
    for (const variable of variables) lines.push(`        - ${emitVariable(variable)}`);
  }
  const ids = ["start"];
  for (const node of nodes) {
    if (node.comment === LOGIN_COMMENT_MARK) {
      lines.push(`    # login: pakai profil "${profile ?? "<nama-profil>"}" (jalankan browser-automation.login sekali; isi form login tidak direkam)`);
      continue;
    }
    if (node.brittle) lines.push("    # rapuh: periksa manual");
    lines.push(`    - ${emitNode(node, profile)}`);
    ids.push(node.id);
  }
  const lastOpen = [...nodes].reverse().find((node) => node.op === "open");
  if (lastOpen) {
    lines.push(`    - ${emitNode({ id: "close", op: "close", session: `{{#${lastOpen.id}.data.session#}}` }, profile)}`);
    ids.push("close");
  }
  lines.push(`    - { id: answer, type: answer, answer: ${yamlString(`Rekaman ${name} selesai dijalankan.`)} }`);
  ids.push("answer");
  lines.push("  edges:");
  for (let index = 0; index + 1 < ids.length; index += 1) lines.push(`    - { source: ${ids[index]}, target: ${ids[index + 1]} }`);
  return `${lines.join("\n")}\n`;
}
