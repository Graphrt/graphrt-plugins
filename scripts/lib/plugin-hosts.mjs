/**
 * Where a plugin can run: the catalog's `desktop_only`.
 *
 * Graphrt Studio (the web host) runs agents on a server, so a plugin that needs this computer (its files, its
 * microphone, a browser or phone session linked to it, a model server on it) cannot work there. `plugin-hosts.json`
 * lists those plugins with a short reason in plain words, and the catalog entry of each carries
 * `desktop_only: true` and `desktop_only_reason`. A plugin without an entry runs on every host.
 *
 * Why it is a catalog field and not a manifest key: every released Desktop reads `graphrt-plugin.json` strictly (an
 * unknown key fails the install), while catalog entries are read leniently, so an app that does not know the field
 * ignores it (the same reason as `min_app_version`, see app-requirements.mjs). Only official plugins are listed
 * here; a community entry never gets the field from this repo.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

export const PLUGIN_HOSTS_FILE_NAME = "plugin-hosts.json";
export const DESKTOP_ONLY_FIELD = "desktop_only";
export const DESKTOP_ONLY_REASON_FIELD = "desktop_only_reason";

const HOST_FIELDS = new Set([DESKTOP_ONLY_FIELD, "reason"]);
const MAX_REASON_LENGTH = 160;

/**
 * Reads `plugin-hosts.json`: plugin name to `{desktop_only: true, reason}`.
 *
 * @param hostsFilePath - File to read (string, default: the repo root file)
 * @returns The declared entries (object)
 * @throws Error - When the file is missing (a missing file would silently ship every plugin as running everywhere) or is not valid JSON
 */
export function readPluginHosts(hostsFilePath = join(REPO_ROOT, PLUGIN_HOSTS_FILE_NAME)) {
  if (!existsSync(hostsFilePath)) throw new Error(`${PLUGIN_HOSTS_FILE_NAME} is missing (${hostsFilePath}): without it the catalog would mark no plugin as Desktop only. Restore it; an empty object {} is a valid file`);
  return JSON.parse(readFileSync(hostsFilePath, "utf8"));
}

/**
 * Lists every problem in the declared entries.
 *
 * @param pluginHosts - Plugin name to `{desktop_only, reason}` (object)
 * @param pluginNames - Plugin directories in the repo (string[])
 * @returns Human-readable problems; empty when the map is valid (string[])
 */
export function findPluginHostProblems(pluginHosts, pluginNames) {
  if (typeof pluginHosts !== "object" || pluginHosts === null || Array.isArray(pluginHosts)) return ["the file must be an object of plugin names"];
  const knownPlugins = new Set(pluginNames);
  const problems = [];
  for (const [pluginName, entry] of Object.entries(pluginHosts)) {
    if (!knownPlugins.has(pluginName)) problems.push(`${pluginName}: no such plugin directory`);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${pluginName}: the entry must be an object`);
      continue;
    }
    for (const field of Object.keys(entry)) {
      if (!HOST_FIELDS.has(field)) problems.push(`${pluginName}: unknown field \`${field}\``);
    }
    if (entry[DESKTOP_ONLY_FIELD] !== true) problems.push(`${pluginName}: \`${DESKTOP_ONLY_FIELD}\` must be true (leave the plugin out to run everywhere)`);
    const reason = entry.reason;
    if (typeof reason !== "string" || !reason.trim()) problems.push(`${pluginName}: \`reason\` must say in plain words why it needs this computer`);
    else if (reason.length > MAX_REASON_LENGTH) problems.push(`${pluginName}: \`reason\` is longer than ${MAX_REASON_LENGTH} characters`);
    else if (/[;←-⇿]/.test(reason)) problems.push(`${pluginName}: \`reason\` is shown to people: no semicolons or arrows`);
  }
  return problems;
}

/**
 * The catalog fields that mark a plugin as Desktop only.
 *
 * @param pluginName - The plugin's name (string)
 * @param pluginHosts - Declared entries by plugin name (object, default: the repo's plugin-hosts.json)
 * @returns `{desktop_only: true, desktop_only_reason}`, or `{}` for a plugin that runs on every host (object)
 */
export function pluginHostFields(pluginName, pluginHosts = readPluginHosts()) {
  if (!Object.hasOwn(pluginHosts, pluginName)) return {};
  const entry = pluginHosts[pluginName];
  if (entry?.[DESKTOP_ONLY_FIELD] !== true) return {};
  return { [DESKTOP_ONLY_FIELD]: true, [DESKTOP_ONLY_REASON_FIELD]: entry.reason };
}
