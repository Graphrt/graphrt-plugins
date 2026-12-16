/**
 * What an action does on an open session: find one element, tap, type, scroll to it, swipe, take a screenshot.
 * Platform differences (locator strategies, gestures) live here and in locators.mjs.
 */
import { chmod, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildLocator, normalizeTarget } from "./locators.mjs";
import { cancelled, invalidInput, notFound, operationFailed } from "./errors.mjs";

const POLL_INTERVAL_MS = 400;
const SCREENSHOT_MAX_AGE_MS = 24 * 3600 * 1000;
export const SWIPE_DIRECTIONS = Object.freeze(["up", "down", "left", "right"]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/**
 * Waits until the target matches an element, then returns its id (the first match: make the target specific).
 *
 * @param appium - Appium client (object)
 * @param session - Session from the manager (object)
 * @param target - Raw `target` argument (object)
 * @param options - `{timeoutMs, signal, sleep}` (object)
 * @returns Element id (Promise<string>)
 * @throws PluginError kind `not_found` - When nothing matched in time
 */
export async function waitForElement(appium, session, target, { timeoutMs, signal, sleep = defaultSleep }) {
  const normalized = normalizeTarget(target);
  const locator = buildLocator(session.platform, normalized);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw cancelled("The action");
    try {
      return await appium.findElement(session.appiumSessionId, locator.using, locator.value, { signal });
    } catch (findError) {
      if (findError?.kind !== "not_found") throw findError;
      if (Date.now() >= deadline) throw notFound(`No element matched ${describeTarget(normalized)} within ${Math.round(timeoutMs / 1000)} s`);
    }
    await sleep(POLL_INTERVAL_MS, signal);
  }
}

/**
 * @param target - From normalizeTarget (object)
 * @returns Short text for messages, e.g. `text "Buy"` (string)
 */
export function describeTarget(target) {
  return `${target.kind.replace("_", " ")}${target.match === "contains" ? " containing" : ""} ${JSON.stringify(target.value)}`;
}

/**
 * Taps one element.
 *
 * @param appium - Appium client (object)
 * @param session - Session (object)
 * @param request - `{target, timeoutMs, signal}` (object)
 * @returns Nothing (Promise<void>)
 */
export async function tapElement(appium, session, { target, timeoutMs, signal, sleep }) {
  const elementId = await waitForElement(appium, session, target, { timeoutMs, signal, sleep });
  await appium.click(session.appiumSessionId, elementId, { signal });
}

/**
 * Types into one element.
 *
 * @param appium - Appium client (object)
 * @param session - Session (object)
 * @param request - `{target, text, clearFirst, timeoutMs, signal}` (object)
 * @returns Nothing (Promise<void>)
 */
export async function typeIntoElement(appium, session, { target, text, clearFirst, timeoutMs, signal, sleep }) {
  const elementId = await waitForElement(appium, session, target, { timeoutMs, signal, sleep });
  if (clearFirst) await appium.clear(session.appiumSessionId, elementId, { signal });
  await appium.type(session.appiumSessionId, elementId, text, { signal });
}

/**
 * Swipes the whole screen. `direction` is where the finger moves: `up` pulls the content up, so the list scrolls down.
 *
 * @param appium - Appium client (object)
 * @param session - Session (object)
 * @param request - `{direction, percent, signal}` (object)
 * @returns Nothing (Promise<void>)
 */
export async function swipeScreen(appium, session, { direction, percent = 0.6, signal }) {
  if (!SWIPE_DIRECTIONS.includes(direction)) throw invalidInput(`\`direction\` must be one of ${SWIPE_DIRECTIONS.join(", ")}`);
  if (session.platform === "ios") {
    await appium.executeScript(session.appiumSessionId, "mobile: swipe", { direction }, { signal });
    return;
  }
  const rect = await appium.windowRect(session.appiumSessionId, { signal });
  const width = Number(rect?.width);
  const height = Number(rect?.height);
  if (!(width > 0 && height > 0)) throw operationFailed("Appium did not report the screen size");
  await appium.executeScript(session.appiumSessionId, "mobile: swipeGesture", { left: Math.round(width * 0.1), top: Math.round(height * 0.2), width: Math.round(width * 0.8), height: Math.round(height * 0.6), direction, percent }, { signal });
}

/**
 * Swipes up until the target is on screen (it is looked for after every swipe, without waiting).
 *
 * @param appium - Appium client (object)
 * @param session - Session (object)
 * @param request - `{target, direction, maxSwipes, signal, sleep}` (object)
 * @returns `{swipes}` how many swipes it took (Promise<object>)
 * @throws PluginError kind `not_found` - When the element did not show up after `maxSwipes` swipes
 */
export async function scrollToElement(appium, session, { target, direction = "up", maxSwipes, signal, sleep }) {
  const normalized = normalizeTarget(target);
  for (let swipes = 0; swipes <= maxSwipes; swipes += 1) {
    try {
      await waitForElement(appium, session, target, { timeoutMs: 0, signal, sleep });
      return { swipes };
    } catch (findError) {
      if (findError?.kind !== "not_found") throw findError;
    }
    if (swipes < maxSwipes) await swipeScreen(appium, session, { direction, signal });
  }
  throw notFound(`${describeTarget(normalized)} did not appear after ${maxSwipes} swipes ${direction}`);
}

/**
 * Saves a screenshot as a PNG under a generated name (mode 600) and deletes files older than 24 hours.
 *
 * @param appium - Appium client (object)
 * @param session - Session (object)
 * @param request - `{directory, signal, now}` (object)
 * @returns `{path, size_bytes}` (Promise<object>)
 */
export async function saveScreenshot(appium, session, { directory, signal, now = () => Date.now() }) {
  const encoded = await appium.screenshot(session.appiumSessionId, { signal });
  const bytes = typeof encoded === "string" ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(PNG_SIGNATURE)) throw operationFailed("Appium did not return a PNG screenshot");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await pruneOldScreenshots(directory, now());
  const path = join(directory, `${session.platform}-${now()}-${randomBytes(4).toString("hex")}.png`);
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  await chmod(path, 0o600);
  return { path, size_bytes: bytes.length };
}

async function pruneOldScreenshots(directory, currentTime) {
  for (const name of await readdir(directory).catch(() => [])) {
    if (!/^(android|ios)-\d+-[0-9a-f]{8}\.png$/.test(name)) continue;
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info && currentTime - info.mtimeMs > SCREENSHOT_MAX_AGE_MS) await unlink(path).catch(() => {});
  }
}

function defaultSleep(milliseconds, signal) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolvePromise();
    }
  });
}
