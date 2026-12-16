/**
 * Checks of every value that ends up in a program's argument list or an Appium request. Nothing is escaped:
 * anything outside these shapes is refused, so a value can never turn into another option or command.
 */
import { invalidInput } from "./errors.mjs";
import { withoutHostRawKeys } from "./host-keys.mjs";

export const PLATFORMS = Object.freeze(["android", "ios"]);
const APP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_-]*)+$/;
const ANDROID_SERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const IOS_UDID_PATTERN = /^[0-9A-Fa-f]{8}-([0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$|^[0-9A-Fa-f]{25,40}$/;
const SETTING_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SETTING_VALUE_PATTERN = /^[A-Za-z0-9._:@/+=,-]{0,200}$/;
const SECRET_VALUE_PATTERN = /^[A-Za-z0-9._@:/+=,%^*!#-]{1,128}$/;
const LOCATOR_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/u;
const URL_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[A-Za-z0-9\-._~:/?#[\]@!$&()*+,;=%]{1,1900}$/;

/** @param value - Text (string) @returns True for a package name or bundle id (boolean) */
export function isAppId(value) {
  return typeof value === "string" && value.length <= 155 && APP_ID_PATTERN.test(value);
}

/** @param value - Text (string) @returns True for an adb serial or an iOS simulator UDID (boolean) */
export function isDeviceId(value) {
  return typeof value === "string" && (ANDROID_SERIAL_PATTERN.test(value) || IOS_UDID_PATTERN.test(value));
}

/**
 * @param platform - `android` or `ios` (string)
 * @returns The platform (string)
 * @throws PluginError kind `invalid_input`
 */
export function validatePlatform(platform) {
  if (!PLATFORMS.includes(platform)) throw invalidInput("`platform` must be \"android\" or \"ios\"");
  return platform;
}

/**
 * @param platform - `android` or `ios` (string)
 * @param device - adb serial or simulator UDID (string)
 * @returns The device id (string)
 * @throws PluginError kind `invalid_input` - When it does not look like a device id of that platform
 */
export function validateDevice(platform, device) {
  const pattern = platform === "android" ? ANDROID_SERIAL_PATTERN : IOS_UDID_PATTERN;
  if (typeof device !== "string" || !pattern.test(device)) {
    throw invalidInput(platform === "android" ? "`device` must be an adb serial such as emulator-5554 or 192.168.1.20:5555" : "`device` must be the UDID of an iOS simulator (xcrun simctl list devices)");
  }
  return device;
}

/**
 * @param appId - Package name or bundle id (string)
 * @returns The app id (string)
 * @throws PluginError kind `invalid_input`
 */
export function validateAppId(appId) {
  if (!isAppId(appId)) throw invalidInput("`app_id` must be a package name or bundle id such as com.example.shop");
  return appId;
}

/**
 * Validates the launch settings (`feature_flags`): names and values are plain words, never anything a program could read as an option.
 *
 * @param flags - Name to value map (object)
 * @returns Entries `[name, text]` (Array)
 * @throws PluginError kind `invalid_input`
 */
export function validateFeatureFlags(rawFlags) {
  if (rawFlags === undefined || rawFlags === null) return [];
  const flags = withoutHostRawKeys(rawFlags);
  if (typeof flags !== "object" || Array.isArray(flags)) throw invalidInput("`feature_flags` must be an object of names and values");
  const entries = Object.entries(flags);
  if (entries.length > 20) throw invalidInput("`feature_flags` may hold at most 20 flags");
  return entries.map(([name, value]) => {
    const text = typeof value === "boolean" || typeof value === "number" ? String(value) : value;
    if (!SETTING_NAME_PATTERN.test(name)) throw invalidInput(`feature flag name ${JSON.stringify(name)} must be letters, digits, ., _ or - and start with a letter`);
    if (typeof text !== "string" || !SETTING_VALUE_PATTERN.test(text)) throw invalidInput(`feature flag ${name}: the value must be a boolean, a number or a short text of letters, digits and . _ : @ / + = , -`);
    return [name, text];
  });
}

/**
 * Validates the test account the app gets at launch. The values come from workflow secrets and are never logged or returned.
 *
 * @param account - `{username, password}` (object)
 * @returns `{username, password}` (object)
 * @throws PluginError kind `invalid_input`
 */
export function validateTestAccount(rawAccount) {
  const account = withoutHostRawKeys(rawAccount);
  if (typeof account !== "object" || account === null || Array.isArray(account)) throw invalidInput("`test_account` must be an object with `username` and `password`");
  for (const field of ["username", "password"]) {
    // graphrt hands a `secret` workflow variable to a plugin it does not trust as a row of asterisks: never log in with that.
    if (typeof account[field] === "string" && /^\*{3,}$/.test(account[field])) {
      throw invalidInput(`test_account.${field} arrived masked: graphrt hides secrets from plugins it does not trust. Run with --trust-plugin mobile-automation (the account is still never logged or returned)`);
    }
    if (typeof account[field] !== "string" || !SECRET_VALUE_PATTERN.test(account[field])) {
      throw invalidInput(`test_account.${field} must be 1-128 characters from letters, digits and . _ @ : / + = , % ^ * ! # - (no spaces, quotes, backslashes, $, & or ;: the app reads it from a launch argument)`);
    }
  }
  return { username: account.username, password: account.password };
}

/**
 * Validates a deep link: a scheme and then characters a link may hold; a quote, a space or a control character never passes.
 *
 * @param url - Link such as myapp://product/1 or https://shop.example.com/p/1 (string)
 * @returns The link (string)
 * @throws PluginError kind `invalid_input`
 */
export function validateDeeplink(url) {
  if (typeof url !== "string" || !URL_PATTERN.test(url) || /^(javascript|file|data|content|intent):/i.test(url)) {
    throw invalidInput("`url` must be a deep link such as myapp://product/1 or https://shop.example.com/p/1 (no spaces or quotes; not javascript:, file:, data:, content: or intent:)");
  }
  return url;
}

/**
 * @param text - Element text, id or accessibility id (string)
 * @param label - Parameter name for the message (string)
 * @returns The text (string)
 * @throws PluginError kind `invalid_input`
 */
export function validateLocatorText(text, label) {
  if (typeof text !== "string" || !LOCATOR_PATTERN.test(text)) throw invalidInput(`${label} must be 1-200 characters without control characters`);
  return text;
}
