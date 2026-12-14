/**
 * Builds the per-process "client" handed to operations: settings, the session manager, the action log and the
 * screenshot writer. The shared runner calls `createClient` for every operation, so the client is cached per
 * distinct settings for the life of the process.
 */
import { join } from "node:path";
import { createHostGuard } from "./address-policy.mjs";
import { createActionLog } from "./action-log.mjs";
import { createBrowserHost } from "./browser-host.mjs";
import { createLoginManager } from "./login-manager.mjs";
import { createProfileStore } from "./profile-store.mjs";
import { createRecorder } from "./recorder.mjs";
import { startEgressProxy } from "./egress-proxy.mjs";
import { permissionDenied } from "./errors.mjs";
import { createNavigationRateLimiter } from "./navigation-policy.mjs";
import { createRobotsChecker } from "./robots-checker.mjs";
import { writeScreenshotFile } from "./screenshots.mjs";
import { createSessionManager } from "./session-manager.mjs";
import { ENV, resolveSettings } from "./settings.mjs";

export const PLUGIN_VERSION = "0.1.0-experimental.13";
export const PROJECT_URL = "https://github.com/Graphrt/graphrt-plugins";
export const PRODUCT_TOKEN = "graphrt-browser-automation";
const PLATFORM_TOKENS = { darwin: "Macintosh; Intel Mac OS X 10_15_7", win32: "Windows NT 10.0; Win64; x64" };

/**
 * Creates a cached client factory with injectable side effects.
 *
 * @param dependencies - Overrides for tests (object, all optional)
 * @param dependencies.launchBrowser - `async () => Browser` (function)
 * @param dependencies.launchHeadedBrowser - `async () => Browser` for login windows; tests pass a headless launcher (function)
 * @param dependencies.resolveHostAddresses - `async (hostname) => string[]` (function)
 * @param dependencies.allowedTestHosts - Hosts exempt from the public-host check. TESTS ONLY, never read from env (string[])
 * @param dependencies.fetchRobotsFile - Replaces the robots.txt fetcher (function)
 * @param dependencies.startProxy - Replaces startEgressProxy (function)
 * @param dependencies.timers - `{setTimeout, clearTimeout}` for session timers (object)
 * @param dependencies.writeLine - Replaces stderr for the action log (function)
 * @param dependencies.now - `() => Date` for the date written into a recorded workflow (function)
 * @param dependencies.recorderLimits - `{maxSteps, maxMinutes}` smaller limits for tests (object)
 * @returns `{createClient({environment}), closeAllClients()}` (object)
 */
export function createClientFactory(dependencies = {}) {
  const clientsBySettings = new Map();
  let sessionKey = null;
  return {
    createClient({ environment }) {
      // The key of the saved logins is kept here and removed from the process environment, so a program this process starts never inherits it.
      // (The kernel still shows the environment the process was started with in /proc/<pid>/environ: see the README.)
      if (environment[ENV.sessionKey]) sessionKey = environment[ENV.sessionKey];
      if (environment === process.env) delete process.env[ENV.sessionKey];
      const settings = resolveSettings(sessionKey && !environment[ENV.sessionKey] ? { ...environment, [ENV.sessionKey]: sessionKey } : environment);
      const settingsKey = JSON.stringify(settings);
      if (!clientsBySettings.has(settingsKey)) clientsBySettings.set(settingsKey, buildClient(settings, dependencies));
      return clientsBySettings.get(settingsKey);
    },
    /** Ends every session and closes every browser this process opened (plugin shutdown). */
    async closeAllClients() {
      await Promise.all([...clientsBySettings.values()].map(async (client) => {
        await client.logins.closeAll();
        await client.recorder.closeAll();
        await client.sessions.closeAll();
        await client.browserHost.close();
        await client.log.flush();
      }));
    },
  };
}

function buildClient(settings, dependencies) {
  const hostGuard = createHostGuard({ resolveHostAddresses: dependencies.resolveHostAddresses, allowedTestHosts: dependencies.allowedTestHosts, pluginName: "browser-automation" });
  const browserHost = createBrowserHost({ launchBrowser: dependencies.launchBrowser, launchHeadedBrowser: dependencies.launchHeadedBrowser, headedHomeDirectory: join(settings.stateDirectory, "chromium-home"), timers: dependencies.timers });
  const robotsChecker = settings.respectRobots
    ? createRobotsChecker({
        hostGuard,
        userAgent: `${PRODUCT_TOKEN}/${PLUGIN_VERSION} (+${PROJECT_URL})`,
        fetchRobotsFile: dependencies.fetchRobotsFile,
        productToken: PRODUCT_TOKEN,
        optOutHint: `Set ${ENV.respectRobots}=0 to ignore robots.txt on a site you own.`,
      })
    : null;
  const log = createActionLog({ auditFile: settings.auditFile, writeLine: dependencies.writeLine });
  const profileStore = createProfileStore({ directory: settings.stateDirectory });
  const sessionDependencies = {
    settings,
    hostGuard,
    browserHost,
    robotsChecker,
    profileStore,
    startProxy: dependencies.startProxy ?? startEgressProxy,
    rateLimiter: createNavigationRateLimiter({ maxPerMinute: settings.maxNavigationsPerMinute }),
    resolveUserAgent: async () => buildBrowserUserAgent(await browserHost.version(), process.platform),
    timers: dependencies.timers,
    now: dependencies.now,
    recorderLimits: dependencies.recorderLimits,
  };
  const sessions = createSessionManager(sessionDependencies);
  const logins = createLoginManager({ ...sessionDependencies, log });
  const recorder = createRecorder({ ...sessionDependencies, log });
  return {
    settings,
    sessions,
    logins,
    recorder,
    profileStore,
    browserHost,
    hostGuard,
    log,
    writeScreenshot: (pngBuffer, pageUrl) => writeScreenshotFile(settings.screenshotDirectory, pngBuffer, pageUrl),
    /**
     * Fails when an agent tool asks for a profile the owner did not offer to tools.
     *
     * @param profile - Profile name (string)
     * @throws PluginError kind `permission_denied` - The name is not in BROWSER_AUTOMATION_TOOL_PROFILES
     */
    requireToolProfile(profile) {
      if (settings.toolProfiles.includes(profile)) return;
      throw permissionDenied(`An agent may not use the saved login "${profile}": it is not listed in ${ENV.toolProfiles}. A workflow node can use it.`);
    },
    /** Fails unless an opt-in variable is exactly "1". Used for agent tool calls to write operations. */
    requireOptIn(environmentName, actionDescription) {
      if (settings.toolAllowInput && environmentName === ENV.toolAllowInput) return;
      throw permissionDenied(`${actionDescription} is off: set ${environmentName}=1 to allow it`);
    },
  };
}

/**
 * Builds the browser's User-Agent: a normal Chrome UA plus an honest token naming this plugin and where to read
 * about it. There is deliberately no override, and nothing here imitates another browser or app.
 *
 * @param browserVersion - Chromium version, e.g. "131.0.6778.33" (string)
 * @param platform - `process.platform` (string)
 * @returns User-Agent header value (string)
 */
export function buildBrowserUserAgent(browserVersion, platform) {
  const platformToken = PLATFORM_TOKENS[platform] ?? "X11; Linux x86_64";
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browserVersion} Safari/537.36 ${PRODUCT_TOKEN}/${PLUGIN_VERSION} (+${PROJECT_URL})`;
}
