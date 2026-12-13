/**
 * Reads the plugin's environment variables into validated settings.
 *
 * There is deliberately no setting that allows internal hosts, no setting that randomises timing, and none that
 * changes the User-Agent: the public-host policy can only be relaxed by injecting `allowedTestHosts` in tests.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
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
});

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
 * @returns Settings: `allowlist`, `screenshotDirectory`, `respectRobots`, `toolAllowInput`, the limits in milliseconds or counts,
 *   `auditFile` (string | null), `strictSubresources`, `liveViewDirectory` (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function resolveSettings(environment = {}) {
  const homeDirectory = environment.HOME || homedir();
  return {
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
  };
}

function resolveDirectory(configuredPath, variableName, defaultPath, homeDirectory) {
  const trimmedPath = configuredPath?.trim();
  if (!trimmedPath) return defaultPath;
  if (trimmedPath === "~") return homeDirectory;
  if (trimmedPath.startsWith("~/")) return join(homeDirectory, trimmedPath.slice(2));
  if (!isAbsolute(trimmedPath)) throw invalidInput(`${variableName} must be absolute or start with ~/, got ${JSON.stringify(trimmedPath)}`);
  return resolve(trimmedPath);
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
