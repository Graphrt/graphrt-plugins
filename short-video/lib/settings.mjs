/**
 * Reads the short-video plugin's environment: the output folder, the niche folder, the program path, the models,
 * the publishing switches (which publisher: the platforms' own APIs, the default, or Composio), and the credentials.
 *
 * A credential is read from its variable (`OPENAI_API_KEY`) or, when that is empty and the credential has one, from
 * the file its `_PATH` variable names (`OPENAI_API_KEY_PATH`), so a key can live in a secrets file outside any repository. The file is
 * read when a call needs the key, never logged and never returned.
 */
import { readFile as defaultReadFile } from "node:fs/promises";
import { fileAccessVariableNames, readFileAccessSettings } from "./file-access.mjs";
import { expandHome, readExecutable, readText } from "./environment-readers.mjs";
import { invalidInput, setupRequired } from "./errors.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { DIRECT_PUBLISHING_VARIABLES, readDirectPublishingSettings } from "./social-publisher.mjs";
import { PUBLISHERS } from "./publishers/platforms.mjs";

export const ENVIRONMENT_PREFIX = "SHORT_VIDEO";
export const FILE_VARIABLES = fileAccessVariableNames(ENVIRONMENT_PREFIX);
/** The manifest's per-call limit; a render's own timeout stays below it so its error still reaches the caller. */
export const CALL_TIMEOUT_MS = 900000;

export const VARIABLES = Object.freeze({
  nichesDir: "SHORT_VIDEO_NICHES_DIR",
  ffmpegBinary: "SHORT_VIDEO_FFMPEG_BINARY",
  publishDryRun: "SHORT_VIDEO_PUBLISH_DRY_RUN",
  publisher: "SHORT_VIDEO_PUBLISHER",
  toolAllowPublish: "SHORT_VIDEO_TOOL_ALLOW_PUBLISH",
  composioUserId: "COMPOSIO_USER_ID",
  composioAccounts: "COMPOSIO_ACCOUNT_IDS",
  instagramUserId: "SHORT_VIDEO_INSTAGRAM_USER_ID",
});

export const CREDENTIALS = Object.freeze({
  openai: { variable: "OPENAI_API_KEY", pathVariable: "OPENAI_API_KEY_PATH", label: "OpenAI API key", hint: "platform.openai.com/api-keys" },
  elevenlabs: { variable: "ELEVENLABS_API_KEY", label: "ElevenLabs API key", hint: "elevenlabs.io > Profile > API keys" },
  composio: { variable: "COMPOSIO_API_KEY", pathVariable: "COMPOSIO_API_KEY_PATH", label: "Composio API key", hint: "platform.composio.dev > Settings > API keys" },
});

/** Every variable the plugin may read, for the manifest's `permissions.env`. */
// The file size caps (SHORT_VIDEO_MAX_INPUT_BYTES, ..._OUTPUT_BYTES) keep their defaults; the list is kept short
// because every name is repeated in the catalog the desktop app downloads.
export const ALL_VARIABLES = Object.freeze([
  FILE_VARIABLES.outputDir, FILE_VARIABLES.inputDirs,
  ...Object.values(VARIABLES),
  ...Object.values(CREDENTIALS).flatMap(({ variable, pathVariable }) => [variable, ...(pathVariable ? [pathVariable] : [])]),
  // The direct publisher's token folder and app credential locations, shared with the social-publisher plugin.
  ...DIRECT_PUBLISHING_VARIABLES,
]);

const MEBIBYTE = 1024 ** 2;
/** The longest single ffmpeg run, well inside the manifest's per-call limit. */
export const FFMPEG_TIMEOUT_MS = 600000;
export const SCRIPT_MODEL = "gpt-5-mini";
export const TTS_MODEL = "gpt-4o-mini-tts";
const ACCOUNT_PLATFORMS = ["youtube", "tiktok", "instagram"];
const MAX_SECRET_FILE_BYTES = 8192;

/**
 * Builds settings from environment variables. Credentials are not read here (see readCredential).
 *
 * @param environment - Environment variables (object)
 * @returns Settings (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function readSettings(environment = {}) {
  const files = readFileAccessSettings(environment, {
    prefix: ENVIRONMENT_PREFIX,
    defaultMaxInputBytes: 512 * MEBIBYTE,
    defaultMaxOutputBytes: 512 * MEBIBYTE,
    maxBytesCeiling: 4096 * MEBIBYTE,
  });
  const nichesText = readText(environment, VARIABLES.nichesDir);
  return {
    files,
    nichesDirectory: nichesText ? expandHome(nichesText, files.homeDirectory, VARIABLES.nichesDir) : null,
    ffmpegCommand: readExecutable(environment, VARIABLES.ffmpegBinary, "ffmpeg"),
    timeoutMs: FFMPEG_TIMEOUT_MS,
    scriptModel: SCRIPT_MODEL,
    ttsModel: TTS_MODEL,
    // Dry run stays on until someone turns it off on purpose: only the exact value "0" does.
    publishDryRun: readText(environment, VARIABLES.publishDryRun) !== "0",
    publisher: readPublisher(environment),
    direct: readDirectPublishingSettings(environment),
    composio: {
      userId: readIdentifier(environment, VARIABLES.composioUserId) ?? "default",
      connectedAccounts: readAccountIds(environment),
    },
    instagramUserId: readIdentifier(environment, VARIABLES.instagramUserId),
  };
}

function readPublisher(environment) {
  const value = readText(environment, VARIABLES.publisher) ?? "direct";
  if (!PUBLISHERS.includes(value)) throw invalidInput(`${VARIABLES.publisher} must be one of ${PUBLISHERS.join(", ")}`);
  return value;
}

/**
 * Reads COMPOSIO_ACCOUNT_IDS, e.g. "youtube=ca_1,tiktok=ca_2": which connected account to use per platform when a
 * Composio user has several.
 *
 * @param environment - Environment variables (object)
 * @returns `{youtube, tiktok, instagram}`, each an id or null (object)
 * @throws PluginError kind `invalid_input` - When an entry is not platform=id
 */
function readAccountIds(environment) {
  const accounts = { youtube: null, tiktok: null, instagram: null };
  const text = readText(environment, VARIABLES.composioAccounts);
  for (const entry of (text ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const match = /^([a-z]+)=([A-Za-z0-9._:@-]{1,200})$/.exec(entry);
    if (!match || !ACCOUNT_PLATFORMS.includes(match[1])) throw invalidInput(`${VARIABLES.composioAccounts} must be like youtube=ca_1,tiktok=ca_2 (platforms: ${ACCOUNT_PLATFORMS.join(", ")})`);
    accounts[match[1]] = match[2];
  }
  return accounts;
}

function readIdentifier(environment, variableName) {
  const value = readText(environment, variableName);
  if (value !== null && !/^[A-Za-z0-9._:@-]{1,200}$/.test(value)) throw invalidInput(`${variableName} must be an id of letters, digits and . _ : @ -`);
  return value;
}

/**
 * Reads one credential: the variable itself, else the file its `_PATH` variable names.
 *
 * @param environment - Environment variables (object)
 * @param credential - One of CREDENTIALS (object)
 * @param dependencies - `{readFile}` override for tests (object, optional)
 * @returns The key (string)
 * @throws PluginError kind `auth_error` - When neither is set, or the file is empty
 * @throws PluginError kind `setup_required` - When the file cannot be read or is too large
 */
export async function readCredential(environment, credential, { readFile = defaultReadFile } = {}) {
  const direct = readText(environment, credential.variable);
  if (direct) return direct;
  const { pathVariable } = credential;
  const configuredPath = pathVariable ? readText(environment, pathVariable) : null;
  if (!configuredPath) {
    const where = pathVariable ? `set ${credential.variable}, or ${pathVariable} to a file that holds it` : `set ${credential.variable}`;
    throw authError(`No ${credential.label}: ${where} (${credential.hint})`);
  }
  const homeDirectory = environment?.HOME;
  const secretPath = expandHome(configuredPath, homeDirectory ?? "", pathVariable);
  let content;
  try {
    content = await readFile(secretPath);
  } catch (readError) {
    throw setupRequired(`${pathVariable} names a file that cannot be read (${readError.code ?? "error"})`);
  }
  if (content.length > MAX_SECRET_FILE_BYTES) throw setupRequired(`${pathVariable} names a file larger than ${MAX_SECRET_FILE_BYTES} bytes; it must hold only the key`);
  const key = content.toString("utf8").trim();
  if (!key || /[\s\0]/.test(key)) throw authError(`${pathVariable} names a file that does not hold a single ${credential.label}`);
  return key;
}

function authError(message) {
  return new PluginError(message, { kind: "auth_error" });
}
