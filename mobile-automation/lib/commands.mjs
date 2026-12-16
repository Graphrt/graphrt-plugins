/**
 * The exact commands the plugin runs, as `{program, args}` with an argument array. `assertAllowedCommand` is the
 * allowlist: a command that no builder here makes (another adb subcommand, another device shell command, a simctl
 * subcommand that is not listed) is refused before anything starts.
 *
 * `adb shell` joins its arguments into one line that the device's shell reads, so every value after `shell` is a
 * validated word or is wrapped in single quotes by `quoteForDeviceShell` (which refuses a quote or control character).
 */
import { invalidInput } from "./errors.mjs";
import { validateAppId, validateDeeplink, validateDevice } from "./validation.mjs";

const ADB_SUBCOMMANDS = new Set(["devices", "get-state", "install", "logcat", "shell"]);
const DEVICE_SHELL_COMMANDS = new Set(["setprop", "getprop", "am", "pm"]);
const SIMCTL_SUBCOMMANDS = new Set(["list", "openurl", "spawn", "terminate"]);
export const FIREBASE_LOG_TAGS = Object.freeze(["FA", "FA-SVC"]);
export const IOS_LOG_PREDICATE = 'eventMessage CONTAINS "Logging event"';

/**
 * Wraps a value for the device's shell in single quotes.
 *
 * @param value - Text without control characters or single quotes (string)
 * @returns The quoted text (string)
 * @throws PluginError kind `invalid_input`
 */
export function quoteForDeviceShell(value) {
  if (typeof value !== "string" || /['\u0000-\u001f\u007f]/u.test(value)) throw invalidInput("A value for the device shell must not hold a quote or a control character");
  return `'${value}'`;
}

/** @returns `adb devices -l` (object) */
export function adbDevicesCommand() {
  return { program: "adb", args: ["devices", "-l"] };
}

/** @param serial - Device serial (string) @returns State query (object) */
export function adbStateCommand(serial) {
  return { program: "adb", args: ["-s", validateDevice("android", serial), "get-state"] };
}

/**
 * @param serial - Device serial (string)
 * @param apkPath - Absolute path of an .apk inside an allowed folder (string)
 * @returns Reinstall command (object)
 */
export function adbInstallCommand(serial, apkPath) {
  return { program: "adb", args: ["-s", validateDevice("android", serial), "install", "-r", "-t", apkPath] };
}

/**
 * @param serial - Device serial (string)
 * @param name - Property name such as debug.firebase.analytics.app (string)
 * @param value - Property value (string)
 * @returns setprop command (object)
 */
export function adbSetPropertyCommand(serial, name, value) {
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name)) throw invalidInput("Invalid Android property name");
  if (!/^[A-Za-z0-9_.:-]{0,100}$/.test(value)) throw invalidInput("Invalid Android property value");
  return { program: "adb", args: ["-s", validateDevice("android", serial), "shell", "setprop", name, value === "" ? "''" : value] };
}

/**
 * @param serial - Device serial (string)
 * @param url - Deep link (string)
 * @param packageName - App that must open it (string)
 * @returns `am start` command (object)
 */
export function adbDeeplinkCommand(serial, url, packageName) {
  return {
    program: "adb",
    args: ["-s", validateDevice("android", serial), "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", quoteForDeviceShell(validateDeeplink(url)), validateAppId(packageName)],
  };
}

/**
 * @param serial - Device serial (string)
 * @param packageName - App to stop (string)
 * @returns `am force-stop` command (object)
 */
export function adbForceStopCommand(serial, packageName) {
  return { program: "adb", args: ["-s", validateDevice("android", serial), "shell", "am", "force-stop", validateAppId(packageName)] };
}

/** @param serial - Device serial (string) @returns Command that empties the log buffer (object) */
export function adbLogcatClearCommand(serial) {
  return { program: "adb", args: ["-s", validateDevice("android", serial), "logcat", "-c"] };
}

/**
 * The live log of the Firebase Analytics tags only (`-s` is `*:S` plus the tags at verbose level).
 *
 * @param serial - Device serial (string)
 * @returns Streaming command (object)
 */
export function adbLogcatStreamCommand(serial) {
  return { program: "adb", args: ["-s", validateDevice("android", serial), "logcat", "-v", "threadtime", "-s", ...FIREBASE_LOG_TAGS.map((tag) => `${tag}:V`)] };
}

/** @returns Command that lists booted simulators as JSON (object) */
export function simctlListCommand() {
  return { program: "xcrun", args: ["simctl", "list", "devices", "--json"] };
}

/**
 * @param udid - Simulator UDID (string)
 * @param url - Deep link (string)
 * @returns `simctl openurl` command (object)
 */
export function simctlOpenUrlCommand(udid, url) {
  return { program: "xcrun", args: ["simctl", "openurl", validateDevice("ios", udid), validateDeeplink(url)] };
}

/**
 * @param udid - Simulator UDID (string)
 * @param bundleId - App to stop (string)
 * @returns `simctl terminate` command (object)
 */
export function simctlTerminateCommand(udid, bundleId) {
  return { program: "xcrun", args: ["simctl", "terminate", validateDevice("ios", udid), validateAppId(bundleId)] };
}

/**
 * The live system log of a simulator, one JSON object per line, only the lines of Firebase's debug logging.
 *
 * @param udid - Simulator UDID (string)
 * @returns Streaming command (object)
 */
export function simctlLogStreamCommand(udid) {
  return { program: "xcrun", args: ["simctl", "spawn", validateDevice("ios", udid), "log", "stream", "--style", "ndjson", "--level", "debug", "--predicate", IOS_LOG_PREDICATE] };
}

/** @returns `appium --version` (object) */
export function appiumVersionCommand() {
  return { program: "appium", args: ["--version"] };
}

/** @returns Command that lists the installed Appium drivers as JSON (object) */
export function appiumDriversCommand() {
  return { program: "appium", args: ["driver", "list", "--installed", "--json"] };
}

/**
 * @param port - Port on 127.0.0.1 (integer)
 * @returns Command that starts a local Appium server (object)
 */
export function appiumServerCommand(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw invalidInput("The Appium port must be an integer from 1024 to 65535");
  return { program: "appium", args: ["server", "--address", "127.0.0.1", "--port", String(port), "--log-level", "warn"] };
}

/**
 * Refuses a command that is not one the builders above make.
 *
 * @param command - `{program, args}` (object)
 * @returns The same command (object)
 * @throws PluginError kind `invalid_input` - When the program or subcommand is not allowed
 */
export function assertAllowedCommand(command) {
  const { program, args } = command;
  const refuse = () => invalidInput(`The command \`${program} ${(args ?? []).slice(0, 4).join(" ")}\` is not allowed`);
  if (program === "adb") {
    const rest = args[0] === "-s" ? args.slice(2) : args;
    if (!ADB_SUBCOMMANDS.has(rest[0])) throw refuse();
    if (rest[0] === "shell" && !DEVICE_SHELL_COMMANDS.has(rest[1])) throw refuse();
    if (rest[0] === "shell" && rest[1] === "am" && !["start", "force-stop"].includes(rest[2])) throw refuse();
    if (rest[0] === "shell" && rest[1] === "pm" && rest[2] !== "list") throw refuse();
    return command;
  }
  if (program === "xcrun") {
    if (args[0] !== "simctl" || !SIMCTL_SUBCOMMANDS.has(args[1])) throw refuse();
    if (args[1] === "spawn" && !(args[3] === "log" && args[4] === "stream")) throw refuse();
    return command;
  }
  if (program === "appium") {
    if (!["--version", "driver", "server"].includes(args[0])) throw refuse();
    return command;
  }
  throw refuse();
}
