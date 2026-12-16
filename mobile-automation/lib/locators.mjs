/**
 * Turns a target (`{id}`, `{text}`, `{accessibility_id}`) into the Appium locator of one platform, and builds the
 * Appium capabilities of a session. Text is escaped for UiAutomator and for iOS predicates; nothing else is
 * interpreted.
 */
import { invalidInput } from "./errors.mjs";
import { withoutHostRawKeys } from "./host-keys.mjs";
import { validateLocatorText } from "./validation.mjs";

export const TARGET_KEYS = Object.freeze(["id", "text", "accessibility_id"]);
const FIREBASE_IOS_ARGUMENTS = Object.freeze(["-FIRAnalyticsDebugEnabled", "-FIRDebugEnabled"]);

/**
 * Checks a target has exactly one of its keys.
 *
 * @param target - `{id | text | accessibility_id, match?}` (object)
 * @returns `{kind, value, match}` (object)
 * @throws PluginError kind `invalid_input`
 */
export function normalizeTarget(rawTarget) {
  const target = withoutHostRawKeys(rawTarget);
  if (typeof target !== "object" || target === null || Array.isArray(target)) throw invalidInput("`target` must be an object such as {\"id\": \"add_to_cart\"} or {\"text\": \"Buy\"}");
  const unknown = Object.keys(target).filter((key) => ![...TARGET_KEYS, "match"].includes(key));
  if (unknown.length > 0) throw invalidInput(`\`target\` has unknown keys: ${unknown.join(", ")}`);
  const given = TARGET_KEYS.filter((key) => target[key] !== undefined);
  if (given.length !== 1) throw invalidInput(`\`target\` needs exactly one of ${TARGET_KEYS.join(", ")}`);
  const match = target.match ?? "exact";
  if (!["exact", "contains"].includes(match)) throw invalidInput("`target.match` must be \"exact\" or \"contains\"");
  if (match === "contains" && given[0] !== "text") throw invalidInput("`target.match: contains` only works with `text`");
  return { kind: given[0], value: validateLocatorText(target[given[0]], `target.${given[0]}`), match };
}

/**
 * @param platform - `android` or `ios` (string)
 * @param target - From normalizeTarget (object)
 * @returns `{using, value}` for Appium's find element (object)
 */
export function buildLocator(platform, { kind, value, match }) {
  if (kind === "accessibility_id") return { using: "accessibility id", value };
  if (platform === "android") {
    if (kind === "id") return { using: "id", value };
    return { using: "-android uiautomator", value: `new UiSelector().${match === "contains" ? "textContains" : "text"}("${escapeUiAutomator(value)}")` };
  }
  if (kind === "id") return { using: "accessibility id", value };
  const comparison = match === "contains" ? "CONTAINS" : "==";
  const quoted = `"${escapePredicate(value)}"`;
  return { using: "-ios predicate string", value: `label ${comparison} ${quoted} OR name ${comparison} ${quoted} OR value ${comparison} ${quoted}` };
}

function escapeUiAutomator(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapePredicate(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Appium capabilities of a session.
 *
 * @param options - `{platform, device, appId, activity, buildPath, firebaseDebug, flags, account, fullReset}` (object)
 * @returns `{capabilities, activateAfterStart}`; activateAfterStart is true when the app must be started with `mobile: activateApp` (object)
 * @throws PluginError kind `invalid_input` - When launch settings need an Android `activity`
 */
export function buildCapabilities({ platform, device, appId, activity, buildPath, firebaseDebug, flags, account }) {
  const launchSettings = [...flags, ...(account ? [["test_username", account.username], ["test_password", account.password]] : [])];
  if (platform === "android") {
    if (launchSettings.length > 0 && !activity) throw invalidInput("`feature_flags` and `test_account` reach an Android app as intent extras, which needs `activity` (the activity that starts the app)");
    const capabilities = { platformName: "Android", "appium:automationName": "UiAutomator2", "appium:udid": device, "appium:appPackage": appId, "appium:noReset": true, "appium:newCommandTimeout": 300 };
    if (activity) {
      capabilities["appium:appActivity"] = activity;
      capabilities["appium:autoLaunch"] = true;
      if (launchSettings.length > 0) capabilities["appium:optionalIntentArguments"] = launchSettings.map(([name, value]) => `--es ${name} ${value}`).join(" ");
    } else {
      capabilities["appium:autoLaunch"] = false;
    }
    return { capabilities, activateAfterStart: !activity };
  }
  const args = [...(firebaseDebug ? FIREBASE_IOS_ARGUMENTS : []), ...launchSettings.flatMap(([name, value]) => [`-${name}`, value])];
  const capabilities = { platformName: "iOS", "appium:automationName": "XCUITest", "appium:udid": device, "appium:bundleId": appId, "appium:noReset": true, "appium:newCommandTimeout": 300 };
  if (buildPath) capabilities["appium:app"] = buildPath;
  if (args.length > 0) capabilities["appium:processArguments"] = { args };
  return { capabilities, activateAfterStart: false };
}

/**
 * @param value - Activity such as .MainActivity or com.example.shop.MainActivity (string)
 * @returns The activity (string)
 * @throws PluginError kind `invalid_input`
 */
export function validateActivity(value) {
  if (typeof value !== "string" || !/^\.?[A-Za-z][A-Za-z0-9_$.]{0,150}$/.test(value)) throw invalidInput("`activity` must be an activity name such as .MainActivity or com.example.shop.MainActivity");
  return value;
}
