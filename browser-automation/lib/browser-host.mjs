/**
 * One headless Chromium per plugin process, launched lazily and closed shortly after the last session ends.
 * Every session gets its own browser context (nothing is shared between sessions or kept afterwards).
 *
 * Chromium runs with the same flags as web-browser and nothing more: no flag hides that it is automated.
 */
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { classifyLaunchError } from "./errors.mjs";

const CLOSE_TIMEOUT_MS = 10000;
const LAUNCH_TIMEOUT_MS = 30000;
export const BROWSER_LINGER_MS = 15000;
// Browser-wide lock on WebRTC UDP, which would otherwise go around the proxy to any address.
export const CHROMIUM_ARGS = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];

/**
 * Creates the browser host.
 *
 * @param options - `{launchBrowser, launchHeadedBrowser, timers, lingerMs}`; all optional, for tests (object)
 * @returns `{newContext(options), newHeadedContext(options), version(), noteSessionCount(count), close(), isOpen()}` (object)
 */
export function createBrowserHost({ launchBrowser = launchWithPlaywright, launchHeadedBrowser = launchHeadedWithPlaywright, timers = globalThis, lingerMs = BROWSER_LINGER_MS } = {}) {
  const state = { browser: null, launchPromise: null, lingerTimer: null };
  const ensureBrowser = async () => {
    if (state.browser && state.browser.isConnected?.() !== false) return state.browser;
    state.launchPromise ??= startBrowser(launchBrowser, state).finally(() => {
      state.launchPromise = null;
    });
    return state.launchPromise;
  };
  const cancelLinger = () => {
    if (state.lingerTimer) timers.clearTimeout(state.lingerTimer);
    state.lingerTimer = null;
  };
  return {
    async newContext(contextOptions) {
      cancelLinger();
      return (await ensureBrowser()).newContext(contextOptions);
    },
    /**
     * Opens a VISIBLE Chromium of its own (never the shared headless one) with one context, for a person to log in or to record.
     * The browser lives exactly as long as the returned handle: `close()` closes the context and the browser.
     *
     * @param contextOptions - Playwright `newContext` options (object)
     * @returns `{context, close()}` (Promise<object>)
     * @throws PluginError kind `setup_required` or `browser_error` - Chromium is missing, or there is no display
     */
    async newHeadedContext(contextOptions) {
      let browser;
      try {
        console.error("[browser-automation] starting a visible Chromium window (login or recording)");
        browser = await launchHeadedBrowser();
      } catch (launchError) {
        throw classifyLaunchError(launchError, { headed: true });
      }
      try {
        const context = await browser.newContext(contextOptions);
        return {
          context,
          close: async () => {
            await closeWithTimeout(context, "login context");
            await closeWithTimeout(browser, "login browser");
          },
        };
      } catch (contextError) {
        await closeWithTimeout(browser, "login browser");
        throw contextError;
      }
    },
    version: async () => (await ensureBrowser()).version(),
    /** Tells the host how many sessions are alive; the browser closes `lingerMs` after the count reaches zero. */
    noteSessionCount(count) {
      cancelLinger();
      if (count > 0 || !state.browser) return;
      state.lingerTimer = timers.setTimeout(() => closeBrowser(state, "no sessions"), lingerMs);
      state.lingerTimer?.unref?.();
    },
    async close() {
      cancelLinger();
      await closeBrowser(state, "plugin shutdown");
    },
    isOpen: () => state.browser !== null,
  };
}

async function startBrowser(launchBrowser, state) {
  let browser;
  try {
    console.error("[browser-automation] starting headless Chromium");
    browser = await launchBrowser();
  } catch (launchError) {
    throw classifyLaunchError(launchError);
  }
  state.browser = browser;
  browser.on?.("disconnected", () => {
    if (state.browser === browser) state.browser = null;
  });
  return browser;
}

async function closeBrowser(state, reason) {
  const openBrowser = state.browser;
  if (!openBrowser) return;
  state.browser = null;
  console.error(`[browser-automation] closing browser (${reason})`);
  await closeWithTimeout(openBrowser, "browser");
}

/**
 * Closes a Playwright object, giving up after 10 seconds.
 *
 * @param closable - Object with `close()` (object)
 * @param label - For the stderr message (string)
 * @returns Nothing
 */
export async function closeWithTimeout(closable, label) {
  let timeoutHandle;
  const timeout = new Promise((resolve) => {
    timeoutHandle = setTimeout(() => resolve("timeout"), CLOSE_TIMEOUT_MS);
  });
  const outcome = await Promise.race([closable.close().then(() => "closed", (closeError) => closeError), timeout]);
  clearTimeout(timeoutHandle);
  if (outcome !== "closed") console.error(`[browser-automation] ${label} close did not finish cleanly: ${outcome?.message ?? outcome}`);
}

/**
 * Makes Playwright look for Chromium inside the plugin's own folder when it is installed there
 * (`PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install chromium`), unless the person chose a place with
 * PLAYWRIGHT_BROWSERS_PATH. That is the install the plugin sandbox can be given (a sandbox can only be told the
 * programs it may start by a path that is the same on every machine). Without a local install nothing changes.
 *
 * @param environment - `process.env`, changed in place (object)
 * @returns True when the folder's browsers will be used (boolean)
 */
export function preferBrowsersInsidePlugin(environment = process.env) {
  if (environment.PLAYWRIGHT_BROWSERS_PATH !== undefined) return false;
  try {
    const folder = join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), ".local-browsers");
    if (!existsSync(folder) || !readdirSync(folder).some((name) => name.startsWith("chromium"))) return false;
    environment.PLAYWRIGHT_BROWSERS_PATH = "0";
    return true;
  } catch {
    return false;
  }
}

async function launchWithPlaywright() {
  // Imported lazily so tests and `npm run sync` work without node_modules.
  preferBrowsersInsidePlugin();
  const { chromium } = await import("playwright");
  return chromium.launch({ headless: true, args: CHROMIUM_ARGS, timeout: LAUNCH_TIMEOUT_MS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
}

async function launchHeadedWithPlaywright() {
  preferBrowsersInsidePlugin();
  const { chromium } = await import("playwright");
  // The same flags as the headless browser, so a login window is as locked down as a session (no WebRTC around the proxy).
  return chromium.launch({ headless: false, args: CHROMIUM_ARGS, timeout: LAUNCH_TIMEOUT_MS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
}
