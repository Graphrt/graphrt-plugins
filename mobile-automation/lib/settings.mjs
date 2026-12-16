/**
 * The mobile-automation environment: what the owner allows (apps, devices, build folders), where files go, the
 * program paths and the limits. Nothing is allowed until the owner lists apps.
 */
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { expandHome, readExecutable, readInteger, readOptInFlag, readText } from "./environment-readers.mjs";
import { invalidInput } from "./errors.mjs";
import { isAppId, isDeviceId } from "./validation.mjs";

export const ENV = Object.freeze({
  allowedApps: "MOBILE_AUTOMATION_ALLOWED_APPS",
  allowedDevices: "MOBILE_AUTOMATION_ALLOWED_DEVICES",
  appDirs: "MOBILE_AUTOMATION_APP_DIRS",
  appiumUrl: "MOBILE_AUTOMATION_APPIUM_URL",
  appiumAutostart: "MOBILE_AUTOMATION_APPIUM_AUTOSTART",
  adbBinary: "MOBILE_AUTOMATION_ADB_BINARY",
  appiumBinary: "MOBILE_AUTOMATION_APPIUM_BINARY",
  xcrunBinary: "MOBILE_AUTOMATION_XCRUN_BINARY",
  screenshotDir: "MOBILE_AUTOMATION_SCREENSHOT_DIR",
  stateDir: "MOBILE_AUTOMATION_STATE_DIR",
  toolAllowInput: "MOBILE_AUTOMATION_TOOL_ALLOW_INPUT",
  maxSessions: "MOBILE_AUTOMATION_MAX_SESSIONS",
  maxSessionMinutes: "MOBILE_AUTOMATION_MAX_SESSION_MINUTES",
  sessionIdleSeconds: "MOBILE_AUTOMATION_SESSION_IDLE_SECONDS",
  maxActions: "MOBILE_AUTOMATION_MAX_ACTIONS",
});

/** Variables of the Android SDK and Xcode that adb, Appium and xcrun need; passed through, never read here. */
export const PASS_THROUGH_ENV = Object.freeze(["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR", "HOME"]);

export const DEFAULT_APPIUM_URL = "http://127.0.0.1:4723";

/**
 * Builds settings from environment variables.
 *
 * @param environment - Environment variables (object)
 * @returns Settings (object)
 * @throws PluginError kind `invalid_input` - When a variable has an invalid value
 */
export function resolveSettings(environment = {}) {
  const home = environment.HOME || homedir();
  const baseDirectory = join(tmpdir(), "graphrt-mobile-automation");
  const stateDirectoryText = readText(environment, ENV.stateDir);
  const screenshotDirectoryText = readText(environment, ENV.screenshotDir);
  return {
    allowedApps: readList(environment, ENV.allowedApps, isAppId, "an app id such as com.example.shop"),
    allowedDevices: readList(environment, ENV.allowedDevices, isDeviceId, "a device id such as emulator-5554 or an iOS simulator UDID"),
    appDirectories: readDirectories(environment, ENV.appDirs, home),
    appiumUrl: readAppiumUrl(environment),
    appiumAutostart: readOptInFlag(environment, ENV.appiumAutostart),
    executables: {
      adb: readExecutable(environment, ENV.adbBinary, "adb"),
      appium: readExecutable(environment, ENV.appiumBinary, "appium"),
      xcrun: readExecutable(environment, ENV.xcrunBinary, "xcrun"),
    },
    screenshotDirectory: screenshotDirectoryText ? expandHome(screenshotDirectoryText, home, ENV.screenshotDir) : join(baseDirectory, "screenshots"),
    stateDirectory: stateDirectoryText ? expandHome(stateDirectoryText, home, ENV.stateDir) : baseDirectory,
    toolAllowInput: readOptInFlag(environment, ENV.toolAllowInput),
    maxSessions: readInteger(environment, ENV.maxSessions, 4, { minimum: 1, maximum: 16 }),
    maxSessionMinutes: readInteger(environment, ENV.maxSessionMinutes, 30, { minimum: 1, maximum: 240 }),
    sessionIdleSeconds: readInteger(environment, ENV.sessionIdleSeconds, 300, { minimum: 10, maximum: 3600 }),
    maxActions: readInteger(environment, ENV.maxActions, 300, { minimum: 1, maximum: 5000 }),
  };
}

function readList(environment, variableName, isValid, description) {
  const text = readText(environment, variableName);
  if (text === null) return [];
  const entries = text.split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    if (!isValid(entry)) throw invalidInput(`${variableName}: ${JSON.stringify(entry)} is not ${description}`);
  }
  return [...new Set(entries)];
}

function readDirectories(environment, variableName, home) {
  const text = readText(environment, variableName);
  if (text === null) return [];
  return text.split(delimiter).map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const directory = expandHome(entry, home, variableName);
    if (!isAbsolute(directory)) throw invalidInput(`${variableName}: ${entry} must be an absolute path`);
    return resolve(directory);
  });
}

/** The Appium server is local: a URL on 127.0.0.1, localhost or ::1, so the plugin never talks to a remote grid by mistake. */
function readAppiumUrl(environment) {
  const text = readText(environment, ENV.appiumUrl) ?? DEFAULT_APPIUM_URL;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw invalidInput(`${ENV.appiumUrl} must be a URL such as ${DEFAULT_APPIUM_URL}`);
  }
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "http:" || !isLoopback || parsed.username || parsed.password) {
    throw invalidInput(`${ENV.appiumUrl} must be an http:// URL on this machine (127.0.0.1, localhost or [::1]) without a login`);
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * Lists every variable the plugin reads, for the manifest.
 *
 * @returns Variable names (string[])
 */
export function listEnvironmentVariables() {
  return [...Object.values(ENV), ...PASS_THROUGH_ENV];
}
