/**
 * The three operations of pii-mask. All are nodes only: a model must never be able to call `unmask`, and the token
 * map lives only in this process's memory (see lib/vault.mjs). No output, log line or error holds a personal value.
 */
import { createDetector } from "../lib/detectors.mjs";
import { settingsFor } from "../lib/config.mjs";
import { invalidInput, piiDetected, vaultUnavailable } from "../lib/errors.mjs";
import { DEFAULT_TTL_MINUTES, VaultStore } from "../lib/vault.mjs";
import { MAX_TEXT_BYTES, mapTexts, structuredInput } from "../lib/walk.mjs";

export const vaults = new VaultStore();

const SETTINGS_PROPERTIES = {
  config_file: { type: "string", description: "A YAML file with the settings below, next to the workflow (relative path), so each client keeps its own rules in a file. The node's own keys win over the file" },
  detect: { type: "array", items: { type: "string" }, description: "Which built-in detectors run: email, phone, nik, npwp, card, account, person, address (default: all)" },
  allow: { type: "array", items: { type: "string" }, description: "Exact values that may stay, e.g. the company's own support address" },
  fields: { description: "Fields of structured input whose whole value is personal: a list of names, or a map of name to type (e.g. `customer_name: PERSON`)" },
  terms: { type: "object", description: "Exact words to mask, by type: `PERSON: [Budi Santoso]`" },
  patterns: { type: "array", description: "Your own patterns: a list of `{name, regex, flags?}`, e.g. `{name: EMPLOYEE_ID, regex: 'EMP-\\d{6}'}`" },
};

const INPUT_PROPERTIES = {
  text: { type: "string", description: "The text to process" },
  structured: { description: "Or an object or list (a record, the rows of a table) to process, keeping its shape" },
};

function pickInput(args) {
  const hasText = args.text !== undefined;
  const hasStructured = args.structured !== undefined;
  if (hasText === hasStructured) throw invalidInput("Give exactly one of `text` or `structured`");
  if (hasText) {
    if (Buffer.byteLength(args.text) > MAX_TEXT_BYTES) throw invalidInput("The text is larger than 5 MB; split it");
    return { kind: "text", value: args.text };
  }
  return { kind: "structured", value: structuredInput(args.structured) };
}

const countBy = (types) => types.reduce((counts, type) => ({ ...counts, [type]: (counts[type] ?? 0) + 1 }), {});

// Replaces the findings of one text with their tokens. A field flagged by the user is masked as a whole.
function maskText(text, fieldType, detector, vault, seen) {
  if (fieldType) {
    if (text.trim() === "") return text;
    seen.push(fieldType);
    return vault.tokenFor(fieldType, text);
  }
  let masked = "";
  let cursor = 0;
  for (const finding of detector.scan(text)) {
    masked += text.slice(cursor, finding.start) + vault.tokenFor(finding.type, text.slice(finding.start, finding.end), finding.key);
    seen.push(finding.type);
    cursor = finding.end;
  }
  return masked + text.slice(cursor);
}

const TOKEN_LOOKALIKE = /\[[A-Z][A-Z0-9_]*_\d+\]/g;

const maskOperation = {
  name: "mask",
  nodeOnly: true,
  title: "Mask personal data",
  description:
    "Replaces personal data in a text or a record with tokens like [EMAIL_1], on this computer and without a model: emails, phone numbers (Indonesian and international, one token however it is written), NIK, NPWP, card numbers, bank account numbers, person names and street addresses (found from the words around them, no model), plus the fields, words and patterns you list. The same value always gets the same token in one run. The token map stays in memory and is not an output; pass `vault` on to the restore step. Returns `masked`, `vault` and `counts`",
  parameters: {
    type: "object",
    properties: {
      ...INPUT_PROPERTIES,
      vault: { type: "string", description: "Which token map to use, at least 16 characters; give `{{#sys.run_id#}}` so every mask step of a run shares tokens. Empty: a new random one, returned as `vault`" },
      ttl_minutes: { type: "integer", minimum: 1, maximum: 1440, default: DEFAULT_TTL_MINUTES, description: "Minutes without use after which the token map is forgotten (default 60)" },
      ...SETTINGS_PROPERTIES,
    },
    required: [],
  },
  run: async ({ args, environment, workflowDir }) => {
    const input = pickInput(args);
    const settings = await settingsFor(args, { workflowDir, environment });
    const detector = createDetector(settings);
    const { handle, vault } = vaults.open(args.vault, args.ttl_minutes);
    const seen = [];
    let lookalikes = 0;
    const rewrite = (text, _path, fieldType) => {
      lookalikes += (text.match(TOKEN_LOOKALIKE) ?? []).length;
      return maskText(text, fieldType, detector, vault, seen);
    };
    const masked = input.kind === "text" ? rewrite(input.value, "", null) : mapTexts(input.value, { fields: settings.fields, rewrite });
    return {
      data: {
        masked,
        vault: handle,
        counts: countBy(seen),
        total: seen.length,
        distinct_values: vault.size,
        token_lookalikes_in_input: lookalikes,
      },
    };
  },
};

// Tolerates what models do to a token: another case, spaces inside the brackets.
const TOKEN_IN_TEXT = /\[\s*([A-Za-z][A-Za-z0-9_]*?)_(\d+)\s*\]/g;

const unmaskOperation = {
  name: "unmask",
  nodeOnly: true,
  title: "Restore personal data",
  description:
    "Puts the original values back where tokens like [EMAIL_1] stand in a text or record (usually a model's answer), using the token map of the mask step. Tokens the map does not know are left as they are and listed in `unknown_tokens`. Its output holds personal data, so use it as the last step before saving or sending. Returns `restored`, `restored_count` and `unknown_tokens`",
  parameters: {
    type: "object",
    properties: {
      ...INPUT_PROPERTIES,
      vault: { type: "string", description: "The `vault` the mask step returned" },
      strict: { type: "boolean", default: false, description: "true to fail when a token is not in the map (a model may invent one)" },
      forget: { type: "boolean", default: false, description: "true to delete the token map after restoring (no later step needs it)" },
    },
    required: ["vault"],
  },
  run: async ({ args }) => {
    const input = pickInput(args);
    const vault = vaults.require(args.vault);
    const unknown = new Set();
    let restoredCount = 0;
    const rewrite = (text) => text.replace(TOKEN_IN_TEXT, (whole, type, number) => {
      const token = `[${type.toUpperCase()}_${number}]`;
      const value = vault.valueOf(token);
      if (value === undefined) {
        unknown.add(token);
        return whole;
      }
      restoredCount += 1;
      return value;
    });
    const restored = input.kind === "text" ? rewrite(input.value) : mapTexts(input.value, { fields: {}, rewrite });
    if (args.strict && unknown.size > 0) {
      throw vaultUnavailable(`The text has ${unknown.size} token(s) that this run never made: ${[...unknown].slice(0, 10).join(", ")}. The model may have invented them`);
    }
    if (args.forget) vaults.forget(args.vault);
    return { data: { restored, restored_count: restoredCount, unknown_tokens: [...unknown], vault_forgotten: Boolean(args.forget) } };
  },
};

const lineOf = (text, offset) => text.slice(0, offset).split("\n").length;

const guardOperation = {
  name: "guard",
  nodeOnly: true,
  title: "Fail when personal data is still there",
  description:
    "Checks a text or record, with the same local detectors as `mask`, and stops the run when personal data is still in it. Put it right before a model node as a safety net. The message names the types, the count and where (a field path or a line), never the values. With `mode: report` it does not stop but returns `clean` and `findings`, to branch on. Returns `clean`, `total`, `counts` and `findings`",
  parameters: {
    type: "object",
    properties: {
      ...INPUT_PROPERTIES,
      mode: { type: "string", enum: ["fail", "report"], default: "fail", description: "fail (default) stops the run; report only reports" },
      ...SETTINGS_PROPERTIES,
    },
    required: [],
  },
  run: async ({ args, environment, workflowDir }) => {
    const input = pickInput(args);
    const settings = await settingsFor(args, { workflowDir, environment });
    const detector = createDetector(settings);
    const findings = [];
    const inspect = (text, path, fieldType) => {
      if (fieldType && text.trim() !== "") findings.push({ type: fieldType, where: path === "" ? "text" : path });
      else if (!fieldType) for (const found of detector.scan(text)) findings.push({ type: found.type, where: path === "" ? `line ${lineOf(text, found.start)}` : path });
      return text;
    };
    if (input.kind === "text") inspect(input.value, "", null);
    else mapTexts(input.value, { fields: settings.fields, rewrite: inspect });
    const counts = countBy(findings.map((finding) => finding.type));
    const result = { clean: findings.length === 0, total: findings.length, counts, findings: findings.slice(0, 100) };
    if (!result.clean && args.mode !== "report") {
      const summary = Object.entries(counts).map(([type, count]) => `${count} ${type}`).join(", ");
      const places = [...new Set(findings.map((finding) => finding.where))].slice(0, 5).join("; ");
      throw piiDetected(`Personal data is still in the input: ${summary} (at ${places}). Run pii-mask.mask first and send its \`masked\` output to the model`);
    }
    return { data: result };
  },
};

export const piiOperations = [maskOperation, unmaskOperation, guardOperation];
