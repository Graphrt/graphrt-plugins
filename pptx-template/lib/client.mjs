/**
 * Settings and the client one pptx-template call works with: allowlisted reads of the template and the
 * template map, the fill (or read) itself in a killable worker process under a memory budget, and the
 * finished deck saved in PPTX_TEMPLATE_OUTPUT_DIR.
 */
import { basename } from "node:path";
import { invalidInput } from "./errors.mjs";
import { fileURLToPath } from "node:url";
import { buildNameHint, createFileAccess, fileAccessVariableNames, readFileAccessSettings } from "./file-access.mjs";
import { readInteger } from "./environment-readers.mjs";
import { assertZipWithinLimits } from "./zip-inspection.mjs";
import { createIsolatedTaskRunner } from "./isolated-task.mjs";
import { checkTemplateMap, parseTemplateMap } from "./template-map.mjs";
import { writeNamedOutput } from "./named-output.mjs";

export const ENVIRONMENT_PREFIX = "PPTX_TEMPLATE";
export const FILE_VARIABLES = fileAccessVariableNames(ENVIRONMENT_PREFIX);
export const LIMIT_VARIABLES = ["PPTX_TEMPLATE_MAX_UNZIPPED_BYTES", "PPTX_TEMPLATE_MAX_MEMORY_MB", "PPTX_TEMPLATE_TIMEOUT_MS"];
export const CALL_TIMEOUT_MS = 120000;
const MEBIBYTE = 1024 ** 2;
const MAX_ZIP_ENTRIES = 20000;
const MAX_MAP_BYTES = MEBIBYTE;
const WORKER_PATH = fileURLToPath(new URL("./deck-worker.mjs", import.meta.url));

/**
 * Builds settings from environment variables.
 *
 * @param environment - Environment variables (object)
 * @returns `{files, maxUnzippedBytes, maxMemoryMb, timeoutMs}` (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function readDeckSettings(environment = {}) {
  return {
    files: readFileAccessSettings(environment, { prefix: ENVIRONMENT_PREFIX, defaultMaxInputBytes: 100 * MEBIBYTE, defaultMaxOutputBytes: 200 * MEBIBYTE, maxBytesCeiling: 1024 * MEBIBYTE }),
    maxUnzippedBytes: readInteger(environment, "PPTX_TEMPLATE_MAX_UNZIPPED_BYTES", 500 * MEBIBYTE, { minimum: MEBIBYTE, maximum: 4096 * MEBIBYTE }),
    maxMemoryMb: readInteger(environment, "PPTX_TEMPLATE_MAX_MEMORY_MB", 1024, { minimum: 128, maximum: 16384 }),
    timeoutMs: readInteger(environment, "PPTX_TEMPLATE_TIMEOUT_MS", 90000, { minimum: 1000, maximum: CALL_TIMEOUT_MS - 20000 }),
  };
}

/**
 * Creates the client for one call.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - `{runTask, fileAccessDependencies, fileSystem}` overrides for tests (object, optional)
 * @returns `{settings, fill, read}` (object)
 */
export function createDeckClient(environment, dependencies = {}) {
  const settings = readDeckSettings(environment);
  const fileAccess = createFileAccess(settings.files, dependencies.fileAccessDependencies);
  // One runner per task, so a timeout or memory error names what was being done.
  const launchers = {
    fill: dependencies.runTask ?? createIsolatedTaskRunner({ workerPath: WORKER_PATH, displayName: "Filling the deck", memoryVariable: "PPTX_TEMPLATE_MAX_MEMORY_MB" }),
    read: dependencies.runTask ?? createIsolatedTaskRunner({ workerPath: WORKER_PATH, displayName: "Reading the deck", memoryVariable: "PPTX_TEMPLATE_MAX_MEMORY_MB" }),
  };
  const runTask = (task, payload, signal) => launchers[task](task, payload, { signal, timeoutMs: settings.timeoutMs, maxMemoryMb: settings.maxMemoryMb });
  const context = { settings, fileAccess, runTask, fileSystem: dependencies.fileSystem };
  return { settings, fill: (request) => fill(context, request), read: (request) => read(context, request) };
}

/**
 * Fills a template and saves the deck.
 *
 * @param context - Client context (object)
 * @param request - `{template, map, values, outputName, overwrite, reportUnchanged, signal}` (object)
 * @returns `{output, template, slides, flags, tableCells, tableCellsChanged, tableChanges}` (object)
 */
async function fill(context, { template, map, values, outputName, overwrite, reportUnchanged, signal }) {
  const templateFile = await context.fileAccess.readInputFile(template, { parameterName: "template", extensions: ["pptx"] });
  assertZipWithinLimits(templateFile.bytes, { maxUnzippedBytes: context.settings.maxUnzippedBytes, maxEntries: MAX_ZIP_ENTRIES });
  const templateMap = await readTemplateMap(context, map);
  const result = await context.runTask("fill", { bytes: templateFile.bytes, map: templateMap, values, reportUnchanged: Boolean(reportUnchanged) }, signal);
  const bytes = Buffer.from(result.bytes);
  const output = outputName
    ? await writeNamedOutput(context.settings.files, { name: outputName, bytes, overwrite, templatePath: templateFile.path }, context.fileSystem)
    : await context.fileAccess.writeOutputFile({ nameHint: `${buildNameHint(undefined, templateFile.path)}-filled`, extension: "pptx" }, bytes);
  return { ...result, bytes: undefined, output, template: templateFile.path };
}

/**
 * Reads a deck's texts from the places a template map names. Nothing is written.
 *
 * @param context - Client context (object)
 * @param request - `{template, map, values, signal}` (object)
 * @returns `{values, flags, slides, template}` (object)
 * @throws PluginError kind `invalid_input` - When no map is given
 */
async function read(context, { template, map, values, signal }) {
  if (map === undefined || map === null || map === "") throw invalidInput("`map` is required: read takes the texts from the places the template map names");
  const templateFile = await context.fileAccess.readInputFile(template, { parameterName: "template", extensions: ["pptx"] });
  assertZipWithinLimits(templateFile.bytes, { maxUnzippedBytes: context.settings.maxUnzippedBytes, maxEntries: MAX_ZIP_ENTRIES });
  const templateMap = await readTemplateMap(context, map);
  const result = await context.runTask("read", { bytes: templateFile.bytes, map: templateMap, values }, signal);
  return { ...result, template: templateFile.path };
}

async function readTemplateMap(context, map) {
  if (map === undefined || map === null || map === "") return null;
  if (typeof map === "object") return checkTemplateMap(map);
  const mapFile = await context.fileAccess.readInputFile(map, { parameterName: "map", extensions: ["yaml", "yml", "json"] });
  if (mapFile.bytes.length > MAX_MAP_BYTES) throw invalidInput(`The template map ${basename(mapFile.path)} is over 1 MiB`);
  return parseTemplateMap(mapFile.bytes.toString("utf8"));
}
