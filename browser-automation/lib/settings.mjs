/**
 * Reads the plugin's environment variables into validated settings.
 *
 * There is deliberately no setting that allows internal hosts, no setting that randomises timing, and none that
 * changes the User-Agent: the public-host policy can only be relaxed by injecting `allowedTestHosts` in tests.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ALLOWED_DOMAINS_ENV, parseAllowedDomains } from "./allowlist.mjs";
import { invalidInput } from "./errors.mjs";
import { resolveLiveViewDirectory } from "./live-view.mjs";

export const ENV = Object.freeze({
  allowedDomains: ALLOWED_DOMAINS_ENV,
  screenshotDir: "BROWSER_AUTOMATION_SCREENSHOT_DIR",
  respectRobots: "BROWSER_AUTOMATION_RESPECT_ROBOTS",
  toolAllowInput: "BROWSER_AUTOMATION_TOOL_ALLOW_INPUT",
  maxActions: "BROWSER_AUTOMATION_MAX_ACTIONS",
  maxSessionMinutes: "BROWSER_AUTOMATION_MAX_SESSION_MINUTES",
  sessionIdleSeconds: "BROWSER_AUTOMATION_SESSION_IDLE_SECONDS",
  maxSessions: "BROWSER_AUTOMATION_MAX_SESSIONS",
  maxNavigationsPerMinute: "BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE",
  minActionIntervalMs: "BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS",
  maxDownloadMb: "BROWSER_AUTOMATION_MAX_DOWNLOAD_MB",
  auditFile: "BROWSER_AUTOMATION_AUDIT_FILE",
  strictSubresources: "BROWSER_AUTOMATION_STRICT_SUBRESOURCES",
  stateDir: "BROWSER_AUTOMATION_STATE_DIR",
  sessionKey: "BROWSER_AUTOMATION_SESSION_KEY",
  toolProfiles: "BROWSER_AUTOMATION_TOOL_PROFILES",
  recordingsDir: "BROWSER_AUTOMATION_RECORDINGS_DIR",
});

/**
 * The variables that grant a folder to graphrt's plugin sandbox (`GRAPHRT_PLUGIN_BROWSER_AUTOMATION__<NAME>_DIR`). They are
 * read only as a fallback for the folder variable of the same folder, so one variable is enough to run confined.
 */
export const FOLDER_GRANTS = Object.freeze({
  [ENV.screenshotDir]: "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR",
  [ENV.stateDir]: "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR",
  [ENV.recordingsDir]: "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR",
});

/**
 * The folder with the Chromium install (Playwright's browsers folder) that graphrt's plugin sandbox may read and start programs from.
 * Not a folder the plugin writes: when `PLAYWRIGHT_BROWSERS_PATH` is not set, Playwright is pointed at it (see `preferBrowsersInsidePlugin`).
 */
export const BROWSERS_DIR_GRANT = "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR";

export const PROFILE_NAME_PATTERN = /^[a-z0-9-]{1,40}$/;

export const DEFAULTS = Object.freeze({
  maxActions: 100,
  maxSessionMinutes: 10,
  sessionIdleSeconds: 120,
  maxSessions: 2,
  maxNavigationsPerMinute: 20,
  minActionIntervalMs: 500,
  maxDownloadMb: 30,
});

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/**
 * Builds settings from environment variables, applying defaults.
 *
 * @param environment - Environment variables (object)
 * @returns Settings: `stateDirectory`, `sessionKey` (the raw base64 text or null; checked only when a profile is used),
 *   `toolProfiles` (names an agent tool may open), `allowlist`, `screenshotDirectory`, `respectRobots`, `toolAllowInput`, the limits in milliseconds or counts,
 *   `auditFile` (string | null), `strictSubresources`, `liveViewDirectory`, `recordingsDirectory` (where `record_stop` also saves the workflow; null when unset) (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function resolveSettings(rawEnvironment = {}) {
  const environment = withFolderGrants(rawEnvironment);
  const homeDirectory = environment.HOME || homedir();
  const settings = {
    allowlist: parseAllowedDomains(environment[ENV.allowedDomains]),
    screenshotDirectory: resolveDirectory(environment[ENV.screenshotDir], ENV.screenshotDir, join(homeDirectory, ".graphrt", "browser-automation", "screenshots"), homeDirectory),
    respectRobots: readBoolean(environment, ENV.respectRobots, true),
    toolAllowInput: String(environment[ENV.toolAllowInput] ?? "") === "1",
    strictSubresources: readBoolean(environment, ENV.strictSubresources, false),
    maxActions: readNumber(environment, ENV.maxActions, DEFAULTS.maxActions, { minimum: 1, maximum: 500, integer: true }),
    maxSessionMs: readNumber(environment, ENV.maxSessionMinutes, DEFAULTS.maxSessionMinutes, { minimum: 1, maximum: 30 }) * 60000,
    sessionIdleMs: readNumber(environment, ENV.sessionIdleSeconds, DEFAULTS.sessionIdleSeconds, { minimum: 5, maximum: 1800 }) * 1000,
    maxSessions: readNumber(environment, ENV.maxSessions, DEFAULTS.maxSessions, { minimum: 1, maximum: 4, integer: true }),
    maxNavigationsPerMinute: readNumber(environment, ENV.maxNavigationsPerMinute, DEFAULTS.maxNavigationsPerMinute, { minimum: 1, maximum: 600, integer: true }),
    minActionIntervalMs: readNumber(environment, ENV.minActionIntervalMs, DEFAULTS.minActionIntervalMs, { minimum: 100, maximum: 5000, integer: true }),
    maxDownloadBytes: readNumber(environment, ENV.maxDownloadMb, DEFAULTS.maxDownloadMb, { minimum: 1, maximum: 200 }) * 1024 * 1024,
    auditFile: resolveAuditFile(environment[ENV.auditFile], homeDirectory),
    liveViewDirectory: resolveLiveViewDirectory(environment),
    stateDirectory: resolveDirectory(environment[ENV.stateDir], ENV.stateDir, join(homeDirectory, ".graphrt", "browser-automation", "profiles"), homeDirectory),
    sessionKey: String(environment[ENV.sessionKey] ?? "").trim() || null,
    toolProfiles: parseProfileList(environment[ENV.toolProfiles]),
    recordingsDirectory: environment[ENV.recordingsDir]?.trim() ? resolveDirectory(environment[ENV.recordingsDir], ENV.recordingsDir, null, homeDirectory) : null,
  };
  // The folders graphrt lets the plugin write are the values of the grant variables, which can differ from the plugin's own folder variables.
  const granted = Object.fromEntries(Object.values(FOLDER_GRANTS).map((grant) => [`the grant ${grant}`, String(environment[grant] ?? "").trim() || null]));
  checkBrowsersDirectory(environment[BROWSERS_DIR_GRANT], homeDirectory, {
    "the screenshot folder": settings.screenshotDirectory,
    "the state folder": settings.stateDirectory,
    "the recordings folder": settings.recordingsDirectory,
    ...granted,
  });
  return settings;
}

/**
 * Refuses a browsers folder the plugin could also write to, or that is or holds the user's home. graphrt's sandbox lets the plugin START any
 * program in `${BROWSERS_DIR}/chromium*-*`; if that folder were (inside, or above) a folder the plugin writes, it could put a program
 * there and run it. The home folder holds far more than browsers.
 *
 * @param browsersDirectory - Value of the browsers folder grant (string | undefined)
 * @param homeDirectory - The user's home (string)
 * @param writableDirectories - Label to folder the plugin may write (the folders, and the sandbox grants of them), null when unset (object)
 * @throws PluginError kind `invalid_input` - When the folder overlaps one of them, or is or holds the home folder
 */
export function checkBrowsersDirectory(browsersDirectory, homeDirectory, writableDirectories) {
  const configured = String(browsersDirectory ?? "").trim();
  if (configured === "") return;
  if (!isAbsolute(configured)) throw invalidInput(`${BROWSERS_DIR_GRANT} must be an absolute path, got ${JSON.stringify(configured)}`);
  const browsers = resolve(configured);
  // A symbolic link must not hide an overlap: every folder is compared as written and as it really is on disk.
  if (isInside(realPath(homeDirectory), realPath(browsers)) || isInside(homeDirectory, browsers)) {
    throw invalidInput(`${BROWSERS_DIR_GRANT} must not be, or hold, your home folder (${homeDirectory}): graphrt would let the plugin start programs from it. Use the folder of the Playwright browsers, e.g. ~/.cache/ms-playwright.`);
  }
  for (const [label, directory] of Object.entries(writableDirectories)) {
    if (directory && [[browsers, directory], [realPath(browsers), realPath(directory)]].some(([left, right]) => isInside(left, right) || isInside(right, left))) {
      throw invalidInput(`${BROWSERS_DIR_GRANT} (${browsers}) overlaps ${label} (${directory}): the plugin could write a program there and have it started. Keep the browsers folder apart from every folder the plugin writes.`);
    }
  }
}

// The path with its symbolic links resolved, as far as it exists (the rest, not created yet, is kept as written).
function realPath(path) {
  let existing = resolve(path);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path);
      rest.push(basename(existing));
      existing = parent;
    }
  }
}

// True when `path` is `folder` or lies below it.
function isInside(path, folder) {
  const relation = relative(resolve(folder), resolve(path));
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

// A folder variable that is not set is filled from its sandbox grant, when the person set that one.
function withFolderGrants(environment) {
  const missing = Object.entries(FOLDER_GRANTS).filter(([own, grant]) => !String(environment[own] ?? "").trim() && String(environment[grant] ?? "").trim());
  if (missing.length === 0) return environment;
  return { ...environment, ...Object.fromEntries(missing.map(([own, grant]) => [own, environment[grant]])) };
}

function resolveDirectory(configuredPath, variableName, defaultPath, homeDirectory) {
  const trimmedPath = configuredPath?.trim();
  if (!trimmedPath) return defaultPath;
  if (trimmedPath === "~") return homeDirectory;
  if (trimmedPath.startsWith("~/")) return join(homeDirectory, trimmedPath.slice(2));
  if (!isAbsolute(trimmedPath)) throw invalidInput(`${variableName} must be absolute or start with ~/, got ${JSON.stringify(trimmedPath)}`);
  return resolve(trimmedPath);
}

/**
 * Reads the list of profile names an agent tool may open.
 *
 * @param rawValue - Comma- or space-separated names, may be empty (string | undefined)
 * @returns Unique profile names; empty means no profile is open to tools (string[])
 * @throws PluginError kind `invalid_input` - A name does not match `[a-z0-9-]{1,40}`
 */
export function parseProfileList(rawValue) {
  const names = String(rawValue ?? "").split(/[\s,]+/).filter(Boolean);
  for (const name of names) {
    if (!PROFILE_NAME_PATTERN.test(name)) throw invalidInput(`${ENV.toolProfiles}: ${JSON.stringify(name)} is not a profile name (lower-case letters, digits and -, up to 40 characters)`);
  }
  return [...new Set(names)];
}

function resolveAuditFile(configuredPath, homeDirectory) {
  if (!configuredPath?.trim()) return null;
  return resolveDirectory(configuredPath, ENV.auditFile, null, homeDirectory);
}

function readBoolean(environment, variableName, defaultValue) {
  const rawValue = String(environment[variableName] ?? "").trim().toLowerCase();
  if (!rawValue) return defaultValue;
  if (TRUE_VALUES.has(rawValue)) return true;
  if (FALSE_VALUES.has(rawValue)) return false;
  throw invalidInput(`${variableName} must be 1 or 0, got ${JSON.stringify(environment[variableName])}`);
}

function readNumber(environment, variableName, defaultValue, { minimum, maximum, integer = false }) {
  const rawValue = environment[variableName];
  if (rawValue === undefined || String(rawValue).trim() === "") return defaultValue;
  const numericValue = Number(rawValue);
  const isValid = Number.isFinite(numericValue) && numericValue >= minimum && numericValue <= maximum && (!integer || Number.isInteger(numericValue));
  if (!isValid) {
    throw invalidInput(`${variableName} must be ${integer ? "an integer" : "a number"} from ${minimum} to ${maximum}, got ${JSON.stringify(rawValue)}`);
  }
  return numericValue;
}
