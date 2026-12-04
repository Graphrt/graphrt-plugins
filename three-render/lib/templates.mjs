/**
 * Scene templates: JSON files, never code. The plugin ships a few in `templates/`; THREE_RENDER_TEMPLATES_DIR adds
 * more (a file there with a shipped template's id replaces it). A template names its parameters, colours, defaults,
 * camera, lights and objects with their animations; see README.md for the format.
 *
 * Every template is checked by resolving it once with its own defaults, so a template that cannot render is reported
 * when it is listed, not in the middle of a render.
 */
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { invalidInput, notFound } from "./errors.mjs";
import { PARAMETER_TYPES, resolveScene } from "./scene-spec.mjs";
import { normaliseColour } from "./colors.mjs";

export const SHIPPED_TEMPLATES_DIRECTORY = fileURLToPath(new URL("../templates/", import.meta.url));
const MAX_TEMPLATE_BYTES = 64 * 1024;
const MAX_TEMPLATES = 100;
const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TEMPLATE_KEYS = ["id", "title", "description", "parameters", "colors", "defaults", "background", "camera", "lights", "objects"];

/**
 * Checks a parsed template file and returns it.
 *
 * @param template - Parsed JSON (unknown)
 * @returns The template (object)
 * @throws PluginError kind `invalid_input` - When the template is malformed or cannot be resolved with its defaults
 */
export function validateTemplate(template) {
  if (!template || typeof template !== "object" || Array.isArray(template)) throw invalidInput("a template must be a JSON object");
  for (const key of Object.keys(template)) if (!TEMPLATE_KEYS.includes(key)) throw invalidInput(`unknown template field \`${key}\``);
  if (typeof template.id !== "string" || !TEMPLATE_ID.test(template.id)) throw invalidInput("template id must be lowercase letters, digits and - (at most 48)");
  for (const key of ["title", "description"]) {
    if (typeof template[key] !== "string" || template[key].length === 0 || template[key].length > 300) throw invalidInput(`template ${key} must be text of at most 300 characters`);
  }
  for (const [name, definition] of Object.entries(template.parameters ?? {})) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) throw invalidInput(`parameter name ${JSON.stringify(name)} must be lower-case letters, digits and _`);
    if (!PARAMETER_TYPES.includes(definition?.type)) throw invalidInput(`parameter ${name}: type must be one of ${PARAMETER_TYPES.join(", ")}`);
    if (definition.default === undefined) throw invalidInput(`parameter ${name} needs a default (use "" for an optional image)`);
  }
  for (const [name, value] of Object.entries(template.colors ?? {})) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) throw invalidInput(`colour name ${JSON.stringify(name)} must be lower-case letters, digits and _`);
    normaliseColour(value, `colors.${name}`);
  }
  resolveScene(template, { template: template.id });
  return template;
}

/**
 * Describes a template for people and agents: what a request can set.
 *
 * @param template - A validated template (object)
 * @returns `{id, title, description, parameters, colors, defaults}` (object)
 */
export function describeTemplate(template) {
  return {
    id: template.id,
    title: template.title,
    description: template.description,
    parameters: template.parameters ?? {},
    colors: template.colors ?? {},
    defaults: { duration: 4, fps: 30, width: 1080, height: 1920, ...template.defaults },
  };
}

async function readTemplateFiles(directory) {
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith(".json")).sort((first, second) => first.name.localeCompare(second.name));
  const results = [];
  for (const entry of entries.slice(0, MAX_TEMPLATES)) {
    const filePath = join(directory, entry.name);
    try {
      const stats = await lstat(filePath);
      if (!stats.isFile() || stats.size > MAX_TEMPLATE_BYTES) throw invalidInput(`${entry.name} must be a plain file of at most ${MAX_TEMPLATE_BYTES} bytes`);
      results.push({ file: entry.name, template: validateTemplate(JSON.parse(await readFile(filePath, "utf8"))) });
    } catch (readError) {
      results.push({ file: entry.name, problem: readError instanceof SyntaxError ? `not valid JSON: ${readError.message}` : readError.message });
    }
  }
  return results;
}

/**
 * Creates the template store of one call.
 *
 * @param settings - From readSettings (object)
 * @returns `{list, get}`: `list()` gives `{templates, problems}`, `get(id)` the template or a `not_found` / `invalid_input` error (object)
 */
export function createTemplateStore(settings) {
  const load = async () => {
    const byId = new Map();
    const problems = [];
    const sources = [["shipped", SHIPPED_TEMPLATES_DIRECTORY], ...(settings.templatesDirectory ? [["custom", settings.templatesDirectory]] : [])];
    for (const [source, directory] of sources) {
      let files;
      try {
        files = await readTemplateFiles(directory);
      } catch (directoryError) {
        problems.push({ source, file: directory === settings.templatesDirectory ? "(templates folder)" : "(shipped templates)", problem: `cannot read the folder: ${directoryError.code ?? directoryError.message}` });
        continue;
      }
      for (const { file, template, problem } of files) {
        if (problem) problems.push({ source, file, problem });
        else byId.set(template.id, { source, template });
      }
    }
    return { byId, problems };
  };
  return {
    list: async () => {
      const { byId, problems } = await load();
      return { templates: [...byId.values()].map(({ source, template }) => ({ ...describeTemplate(template), source })), problems };
    },
    get: async (id) => {
      const { byId, problems } = await load();
      const found = byId.get(id);
      if (found) return found.template;
      const broken = problems.find((entry) => entry.file === `${id}.json`);
      if (broken) throw invalidInput(`template ${id} is invalid: ${broken.problem}`);
      throw notFound(`no template named ${JSON.stringify(id)}; use list_templates (known: ${[...byId.keys()].join(", ")})`);
    },
  };
}
