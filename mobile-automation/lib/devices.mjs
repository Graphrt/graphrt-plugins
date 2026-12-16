/**
 * Reads what adb and simctl say about devices, and checks a build file before it is installed.
 */
import { realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { deviceUnavailable, invalidInput, notFound, permissionDenied } from "./errors.mjs";

/**
 * Parses `adb devices -l`.
 *
 * @param output - Standard output of adb (string)
 * @returns `[{serial, state, model}]` (object[])
 *
 * @example
 * parseAdbDevices("List of devices attached\nemulator-5554          device product:sdk model:Pixel_6 device:emu64 transport_id:1\n");
 * // [{ serial: "emulator-5554", state: "device", model: "Pixel_6" }]
 */
export function parseAdbDevices(output) {
  const devices = [];
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 2 || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const model = fields.find((field) => field.startsWith("model:"))?.slice("model:".length) ?? null;
    devices.push({ serial: fields[0], state: fields[1], model });
  }
  return devices;
}

/**
 * Parses `xcrun simctl list devices --json`.
 *
 * @param output - Standard output of simctl (string)
 * @returns `[{udid, name, state, runtime}]` of the simulators that are available (object[])
 * @throws PluginError kind `plugin_error` - When the output is not JSON
 */
export function parseSimctlDevices(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw deviceUnavailable("xcrun simctl printed something that is not JSON");
  }
  const devices = [];
  for (const [runtime, list] of Object.entries(parsed?.devices ?? {})) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (entry?.isAvailable === false || typeof entry?.udid !== "string") continue;
      devices.push({ udid: entry.udid, name: String(entry.name ?? ""), state: String(entry.state ?? ""), runtime: runtime.replace(/^.*SimRuntime\./, "") });
    }
  }
  return devices;
}

/**
 * Resolves the Android device: the one asked for, or the only one attached.
 *
 * @param devices - From parseAdbDevices (object[])
 * @param requested - Serial from the caller, or undefined (string | undefined)
 * @returns The serial (string)
 * @throws PluginError kind `device_unavailable` | `invalid_input`
 */
export function pickAndroidDevice(devices, requested) {
  const ready = devices.filter((device) => device.state === "device");
  if (requested) {
    const found = devices.find((device) => device.serial === requested);
    if (!found) throw deviceUnavailable(`No Android device ${requested} is attached (adb devices shows: ${devices.map((device) => device.serial).join(", ") || "nothing"})`);
    if (found.state !== "device") throw deviceUnavailable(`The Android device ${requested} is ${found.state}, not ready`);
    return requested;
  }
  if (ready.length === 1) return ready[0].serial;
  throw invalidInput(ready.length === 0 ? "No Android device is attached and ready: start an emulator or connect a device, then pass `device`" : `Several Android devices are ready (${ready.map((device) => device.serial).join(", ")}): pass \`device\``);
}

/**
 * @param simulators - From parseSimctlDevices (object[])
 * @param udid - Simulator UDID (string)
 * @returns The simulator (object)
 * @throws PluginError kind `device_unavailable`
 */
export function pickSimulator(simulators, udid) {
  const found = simulators.find((simulator) => simulator.udid.toLowerCase() === udid.toLowerCase());
  if (!found) throw deviceUnavailable(`No iOS simulator ${udid} exists (xcrun simctl list devices). Physical iPhones are not supported`);
  return found;
}

const BUILD_EXTENSIONS = { android: [".apk"], ios: [".app", ".ipa", ".zip"] };

/**
 * Checks that a build is a real file inside one of the allowed folders (symlinks are followed first), and of the
 * right kind for the platform.
 *
 * @param buildPath - Path from the caller (string)
 * @param platform - `android` or `ios` (string)
 * @param appDirectories - Allowed absolute folders (string[])
 * @returns The real absolute path (Promise<string>)
 * @throws PluginError kind `permission_denied` | `not_found` | `invalid_input`
 */
export async function resolveBuildPath(buildPath, platform, appDirectories) {
  if (appDirectories.length === 0) throw permissionDenied("Installing a build needs MOBILE_AUTOMATION_APP_DIRS: the folder(s) the owner keeps test builds in");
  if (typeof buildPath !== "string" || buildPath === "" || buildPath.includes("\0")) throw invalidInput("`build` must be a path to an .apk (Android) or .app/.ipa/.zip (iOS)");
  const extension = extname(buildPath).toLowerCase();
  if (!BUILD_EXTENSIONS[platform].includes(extension)) throw invalidInput(`\`build\` for ${platform} must end in ${BUILD_EXTENSIONS[platform].join(", ")}`);
  const candidate = isAbsolute(buildPath) ? buildPath : join(appDirectories[0], buildPath);
  let realFile;
  try {
    realFile = await realpath(resolve(candidate));
  } catch {
    throw notFound("The build file does not exist (relative paths start in the first MOBILE_AUTOMATION_APP_DIRS folder)");
  }
  const insideAllowedFolder = (await Promise.all(appDirectories.map(async (directory) => {
    const realDirectory = await realpath(directory).catch(() => null);
    if (!realDirectory) return false;
    const path = relative(realDirectory, realFile);
    return path !== "" && !path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path);
  }))).some(Boolean);
  if (!insideAllowedFolder) throw permissionDenied("The build is not inside a folder of MOBILE_AUTOMATION_APP_DIRS");
  const info = await stat(realFile);
  if (extension === ".app" ? !info.isDirectory() : !info.isFile()) throw invalidInput("`build` is not the kind of file the platform installs");
  return realFile;
}
