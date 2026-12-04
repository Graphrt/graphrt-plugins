/**
 * Reads the three-render plugin's environment: the file allowlist, the template folder, the program paths and the
 * render timeout.
 */
import { fileAccessVariableNames, readFileAccessSettings } from "./file-access.mjs";
import { expandHome, readExecutable, readInteger, readText } from "./environment-readers.mjs";
import { invalidInput } from "./errors.mjs";

export const ENVIRONMENT_PREFIX = "THREE_RENDER";
export const FILE_VARIABLES = fileAccessVariableNames(ENVIRONMENT_PREFIX);
export const VARIABLES = Object.freeze({
  templatesDir: "THREE_RENDER_TEMPLATES_DIR",
  ffmpegBinary: "THREE_RENDER_FFMPEG_BINARY",
  ffprobeBinary: "THREE_RENDER_FFPROBE_BINARY",
  xvfbBinary: "THREE_RENDER_XVFB_BINARY",
  display: "THREE_RENDER_DISPLAY",
  timeoutMs: "THREE_RENDER_TIMEOUT_MS",
});
export const ALL_VARIABLES = Object.freeze([FILE_VARIABLES.inputDirs, FILE_VARIABLES.outputDir, ...Object.values(VARIABLES)]);
/** The manifest's per-call limit; a render's own timeout stays below it so its error still reaches the caller. */
export const CALL_TIMEOUT_MS = 900000;
export const DISPLAY_MODES = Object.freeze(["virtual", "inherit"]);
const MEBIBYTE = 1024 ** 2;

/**
 * Builds settings from environment variables.
 *
 * @param environment - Environment variables (object)
 * @returns `{files, templatesDirectory, ffmpegCommand, ffprobeCommand, xvfbCommand, displayMode, timeoutMs}` (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function readSettings(environment = {}) {
  const files = readFileAccessSettings(environment, {
    prefix: ENVIRONMENT_PREFIX,
    defaultMaxInputBytes: 64 * MEBIBYTE,
    defaultMaxOutputBytes: 1024 * MEBIBYTE,
    maxBytesCeiling: 8192 * MEBIBYTE,
  });
  const templatesText = readText(environment, VARIABLES.templatesDir);
  const displayMode = readText(environment, VARIABLES.display) ?? "virtual";
  if (!DISPLAY_MODES.includes(displayMode)) throw invalidInput(`${VARIABLES.display} must be one of ${DISPLAY_MODES.join(", ")}, got ${JSON.stringify(displayMode)}`);
  return {
    files,
    templatesDirectory: templatesText ? expandHome(templatesText, files.homeDirectory, VARIABLES.templatesDir) : null,
    ffmpegCommand: readExecutable(environment, VARIABLES.ffmpegBinary, "ffmpeg"),
    ffprobeCommand: readExecutable(environment, VARIABLES.ffprobeBinary, "ffprobe"),
    xvfbCommand: readExecutable(environment, VARIABLES.xvfbBinary, "Xvfb"),
    displayMode,
    timeoutMs: readInteger(environment, VARIABLES.timeoutMs, 600000, { minimum: 5000, maximum: CALL_TIMEOUT_MS - 20000 }),
  };
}
