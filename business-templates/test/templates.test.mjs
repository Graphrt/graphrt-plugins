import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { describeAppRequirement } from "../../scripts/lib/app-requirements.mjs";
import { readTemplates, renderManifest } from "../sync-templates.mjs";

const PLUGIN_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(PLUGIN_DIRECTORY, "..");
const manifestText = readFileSync(join(PLUGIN_DIRECTORY, "graphrt-plugin.json"), "utf8");
const manifest = JSON.parse(manifestText);
const templates = readTemplates(readFileSync(join(PLUGIN_DIRECTORY, "templates.yaml"), "utf8"));
const displayNames = JSON.parse(readFileSync(join(REPO_ROOT, "plugin-names.json"), "utf8"));

// The limits graphrt enforces on `templates` (graphrt-plugin, mcp_preset.rs) and the ones this plugin sets itself.
const GRAPHRT_LIMITS = { templates: 20, title: 120, description: 400, prompt: 4000 };
const MAX_TITLE = 40;
const MAX_DESCRIPTION = 200;
const REQUIRED_TEMPLATE_IDS = ["laporan-bulanan", "rekap-kampanye", "cek-kualitas-data", "rangkuman-umpan-balik", "catatan-perubahan-rilis", "kalender-konten-mingguan"];

const BANNED_SYMBOLS = [
  [/->|=>|→/u, "an arrow"],
  [/;/u, "a semicolon"],
  [/[—–]/u, "a long dash"],
  [/\p{L}-\p{L}/u, "a hyphenated compound word"],
  [/\s-\s/u, "a dash between words"],
];
const BANNED_WORDS = [
  /\b(api|json|sql|webhook|endpoint|query|token|parameter|payload|script|pipeline|workflow|dataset|dashboard)\b/iu,
  /\b(terbaik|revolusioner|canggih|powerful|seamless|unlock|supercharge|game changer|solusi lengkap|tingkatkan|maksimalkan)\b/iu,
];

/** Every prose text of a template: Indonesian and, when present, English. */
function proseOf(template) {
  return [
    ["title", template.title], ["description", template.description], ["prompt", template.prompt],
    ["en.title", template.en?.title], ["en.description", template.en?.description], ["en.prompt", template.en?.prompt],
  ].filter(([, text]) => typeof text === "string");
}

test("the manifest is what templates.yaml produces", () => {
  assert.equal(manifestText, renderManifest(manifestText, templates), "run `npm run sync` in business-templates/");
});

test("the manifest has only keys graphrt and the repo know, and no minimum graphrt version", () => {
  assert.equal(manifest.name, "business-templates");
  assert.equal(manifest.runtime, "process");
  assert.deepEqual(manifest.nodes, []);
  assert.equal(manifest.permissions.network, false);
  assert.equal(manifest.permissions.env, undefined);
  assert.equal(Object.hasOwn(manifest, "min_graphrt_version"), false, "starter prompts need no runtime feature, so no version is demanded");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(describeAppRequirement(manifest, {}).minAppVersion, "0.2.0", "Desktop 0.2.0 is the first to read `templates`");
});

test("each manifest template has the four fields graphrt reads and nothing else", () => {
  assert.deepEqual(manifest.templates.map((template) => Object.keys(template)), manifest.templates.map(() => ["id", "title", "description", "prompt"]));
});

test("the manifest templates pass graphrt's own checks", () => {
  assert.ok(manifest.templates.length <= GRAPHRT_LIMITS.templates);
  const ids = new Set();
  for (const { id, title, description, prompt } of manifest.templates) {
    assert.match(id, /^[a-z0-9-]{1,64}$/, `id ${id}`);
    assert.equal(ids.has(id), false, `duplicate id ${id}`);
    ids.add(id);
    for (const [field, text, max] of [["title", title, GRAPHRT_LIMITS.title], ["description", description, GRAPHRT_LIMITS.description], ["prompt", prompt, GRAPHRT_LIMITS.prompt]]) {
      assert.ok(text.trim().length > 0 && [...text].length <= max, `${id}: ${field} must be 1 to ${max} characters`);
      assert.equal(/[\p{Cc}]/u.test(text.replaceAll("\n", "")), false, `${id}: ${field} has a control character`);
    }
  }
});

test("the pack has the six templates the plugin promises", () => {
  assert.deepEqual(templates.map((template) => template.id), REQUIRED_TEMPLATE_IDS);
});

test("a card has a short title, a one sentence description and a prompt that asks first and waits for approval", () => {
  for (const template of templates) {
    assert.ok([...template.title].length <= MAX_TITLE, `${template.id}: title is longer than ${MAX_TITLE}`);
    assert.ok([...template.description].length <= MAX_DESCRIPTION, `${template.id}: description is longer than ${MAX_DESCRIPTION}`);
    assert.equal(template.description.match(/[.!?](\s|$)/gu)?.length, 1, `${template.id}: description must be one sentence`);
    assert.match(template.prompt, /tanya saya/u, `${template.id}: the prompt must ask the person first`);
    assert.match(template.prompt, /setuju/u, `${template.id}: the prompt must wait for the person's approval`);
    assert.match(template.prompt, /Jangan/u, `${template.id}: the prompt must say what is never done`);
  }
});

test("every template has an English version with the same three fields", () => {
  for (const template of templates) {
    assert.deepEqual(Object.keys(template.en ?? {}).sort(), ["description", "prompt", "title"], template.id);
    assert.equal(template.en.description.match(/[.!?](\s|$)/gu)?.length, 1, `${template.id}: English description must be one sentence`);
    assert.match(template.en.prompt, /agree/u, `${template.id}: the English prompt must wait for approval too`);
  }
});

test("the writing is plain: no arrows, semicolons, dashes, hyphenated compounds, technical or sales words", () => {
  for (const template of templates) {
    for (const [field, text] of proseOf(template)) {
      for (const [pattern, name] of BANNED_SYMBOLS) assert.equal(pattern.test(text), false, `${template.id} ${field} has ${name}`);
      for (const pattern of BANNED_WORDS) assert.equal(pattern.test(text), false, `${template.id} ${field} has a banned word: ${text.match(pattern)?.[0]}`);
    }
  }
});

test("needs name real plugins and the prompt names each group by display name", () => {
  const pluginDirectories = new Set(readdirSync(REPO_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(REPO_ROOT, entry.name, "graphrt-plugin.json"))).map((entry) => entry.name));
  for (const template of templates) {
    assert.ok(template.needs.length > 0, `${template.id}: needs`);
    for (const group of template.needs) {
      assert.ok(Array.isArray(group) && group.length > 0, `${template.id}: each needs item is a list of plugins`);
      for (const plugin of group) {
        assert.ok(pluginDirectories.has(plugin), `${template.id}: no plugin named ${plugin} in this repo`);
        assert.ok(displayNames[plugin], `${template.id}: ${plugin} has no display name`);
      }
      for (const field of ["prompt", "en.prompt"]) {
        const text = field === "prompt" ? template.prompt : template.en.prompt;
        assert.ok(group.some((plugin) => text.includes(displayNames[plugin])), `${template.id} ${field} names none of ${group.join(", ")}`);
      }
    }
  }
});

test("a prompt shows its draft to the person before it saves or adds anything", () => {
  for (const template of templates) {
    const showAt = template.prompt.indexOf("Tunjukkan");
    assert.ok(showAt > 0, `${template.id}: no step that shows the draft first`);
    for (const writing of ["simpan", "tambahkan", "tulis daftar temuan ke lembar"]) {
      const at = template.prompt.indexOf(writing);
      assert.ok(at === -1 || at > showAt, `${template.id}: "${writing}" comes before the draft is shown`);
    }
  }
});

test("plugin.mjs answers the handshake and refuses what it does not have", async () => {
  const child = spawn(process.execPath, [join(PLUGIN_DIRECTORY, "plugin.mjs")], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = [];
  child.stdout.setEncoding("utf8");
  let buffer = "";
  const waiting = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      lines.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
    for (const resolve of waiting.splice(0)) resolve();
  });
  const reply = async () => {
    while (lines.length === 0) await new Promise((resolve) => waiting.push(resolve));
    return lines.shift();
  };
  const exited = new Promise((resolve) => child.on("exit", resolve));
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    assert.deepEqual(await reply(), { jsonrpc: "2.0", id: 1, result: { protocol_version: 1, name: "business-templates" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "node.run", params: { kind: "business-templates.none" } })}\n`);
    assert.equal((await reply()).error.code, -32601);
    child.stdin.write("not json\n");
    assert.equal((await reply()).error.code, -32700);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "shutdown" })}\n`);
    assert.equal(await exited, 0);
  } finally {
    child.kill();
  }
});
