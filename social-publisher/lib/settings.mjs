/**
 * Reads the social-publisher plugin's environment: the folders videos may be read from, the dry-run and agent
 * switches, and the direct publishing settings (token folder, app credentials' locations, TikTok private mode,
 * Graph API version). App credentials and tokens are read only when a call needs them.
 */
import { fileAccessVariableNames, readFileAccessSettings } from "./file-access.mjs";
import { readText } from "./environment-readers.mjs";
import { DIRECT_PUBLISHING_VARIABLES, readDirectPublishingSettings } from "./social-publisher.mjs";

export const ENVIRONMENT_PREFIX = "SOCIAL_PUBLISHER";
export const FILE_VARIABLES = fileAccessVariableNames(ENVIRONMENT_PREFIX);
/** The manifest's per-call limit: uploads plus TikTok and Instagram processing fit well inside it. */
export const CALL_TIMEOUT_MS = 900000;

export const VARIABLES = Object.freeze({
  dryRun: "SOCIAL_PUBLISHER_DRY_RUN",
  toolAllowPublish: "SOCIAL_PUBLISHER_TOOL_ALLOW_PUBLISH",
});

/** Every variable the plugin may read, for the manifest's `permissions.env`. */
export const ALL_VARIABLES = Object.freeze([FILE_VARIABLES.inputDirs, ...Object.values(VARIABLES), ...DIRECT_PUBLISHING_VARIABLES]);

const MEBIBYTE = 1024 ** 2;

/**
 * Builds settings from environment variables.
 *
 * @param environment - Environment variables (object)
 * @returns `{files, dryRun, direct}` (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function readSettings(environment = {}) {
  return {
    files: readFileAccessSettings(environment, { prefix: ENVIRONMENT_PREFIX, defaultMaxInputBytes: 4096 * MEBIBYTE, defaultMaxOutputBytes: MEBIBYTE, maxBytesCeiling: 4096 * MEBIBYTE }),
    // Dry run stays on until someone turns it off on purpose: only the exact value "0" does.
    dryRun: readText(environment, VARIABLES.dryRun) !== "0",
    direct: readDirectPublishingSettings(environment),
  };
}
