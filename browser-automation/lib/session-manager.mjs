/**
 * Browser sessions kept in the memory of the plugin process.
 *
 * `open` creates a session (one fresh browser context with its own egress proxy, one page) and returns a random id;
 * later steps pass that id. A session ends on `close`, after the idle time, after the total time limit, on a limit
 * (`limit_reached`), on a 429 from the site, or when the plugin stops. Using an ended or unknown session is
 * `session_lost`: the plugin never recovers one silently. One action runs at a time per session.
 *
 * Network layers, outermost first: the owner's allowlist (navigation-policy.mjs, asked by the request guard for every
 * main-frame navigation and redirect hop), the public-host guard and robots.txt (address-policy.mjs, robots-checker.mjs),
 * the per-session egress proxy (egress-proxy.mjs, which re-checks addresses and cuts downloads), and the page
 * hardening script (no WebRTC, WebSocket only as wss to allowlisted hosts).
 */
import { randomBytes } from "node:crypto";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { closeWithTimeout } from "./browser-host.mjs";
import { cancelled, challengeDetected, invalidInput, limitReached, networkError, notFound, permissionDenied, rateLimited, runStep, sessionLost, timeoutError } from "./errors.mjs";
import { startLiveView, buildFrameName } from "./live-view.mjs";
import { createNavigationPolicy } from "./navigation-policy.mjs";
import { assertUrlAllowed, isHostAllowed } from "./allowlist.mjs";
import { buildHardeningArgument, hardenScopeInPage } from "./page-hardening.mjs";
import { evaluateInIsolatedWorld } from "./page-reader.mjs";
import { detectChallengeInPage } from "./page-scripts.mjs";
import { createRequestGuard, isMainFrameNavigation } from "./request-guard.mjs";
import { hostnameOf, isHttpUrl, parseNavigableUrl, shortenUrl } from "./url-policy.mjs";

export const MAX_REQUESTS_PER_PAGE = 1000;
const MAX_TOMBSTONES = 200;
// Chromium skips the proxy for loopback hosts unless told otherwise; never rely on Playwright's default.
export const PROXY_BYPASS_RULES = "<-loopback>";
const SESSION_ID_BYTES = 16;
export const SETTLE_AFTER_WRITE_MS = 150;

/**
 * Creates the session manager.
 *
 * @param dependencies - `{settings, hostGuard, browserHost, startProxy, robotsChecker, rateLimiter, resolveUserAgent, timers, now}` (object)
 * @returns `{open(request), find(sessionId), run(session, options, task), close(sessionId, reason), closeAll(), count()}` (object)
 */
export function createSessionManager(dependencies) {
  const { settings, browserHost, timers = globalThis } = dependencies;
  const sessions = new Map();
  const tombstones = new Map();
  const noteCount = () => browserHost.noteSessionCount(sessions.size);

  const endSession = async (session, reason) => {
    if (session.ended) return;
    session.ended = true;
    sessions.delete(session.id);
    tombstones.set(session.id, reason);
    if (tombstones.size > MAX_TOMBSTONES) tombstones.delete(tombstones.keys().next().value);
    timers.clearTimeout(session.idleTimer);
    timers.clearTimeout(session.durationTimer);
    await session.liveView?.stop().catch(() => {});
    await closeWithTimeout(session.context, "context");
    await session.proxy.close().catch(() => {});
    noteCount();
  };

  const touch = (session) => {
    timers.clearTimeout(session.idleTimer);
    session.idleTimer = timers.setTimeout(() => endSession(session, `idle for ${Math.round(settings.sessionIdleMs / 1000)} s`), settings.sessionIdleMs);
    session.idleTimer.unref?.();
  };

  return {
    async open(request) {
      const target = parseNavigableUrl(request.url);
      assertUrlAllowed(settings.allowlist, target.href);
      if (sessions.size >= settings.maxSessions) {
        throw limitReached(`${sessions.size} sessions are open, the most BROWSER_AUTOMATION_MAX_SESSIONS allows; close one first`);
      }
      const operationSignal = combineSignals(request.signal, AbortSignal.timeout(request.timeoutMs + 25000));
      await dependencies.hostGuard.assertPublicHost(target.hostname, { signal: operationSignal });
      if (dependencies.robotsChecker) await dependencies.robotsChecker.assertAllowed(target.href, { signal: operationSignal });
      const session = await buildSession(dependencies);
      sessions.set(session.id, session);
      noteCount();
      session.durationTimer = timers.setTimeout(() => endSession(session, `over the ${Math.round(settings.maxSessionMs / 60000)} minute session limit`), settings.maxSessionMs);
      session.durationTimer.unref?.();
      touch(session);
      try {
        await runStep("open page", () => session.queue.run(() => navigateFirst(session, target, request, operationSignal)));
        return session;
      } catch (openError) {
        await endSession(session, "open failed");
        throw openError;
      }
    },
    /** Returns the live session or throws `session_lost`. */
    find(sessionId) {
      const session = sessions.get(String(sessionId ?? ""));
      if (session) return session;
      const reason = tombstones.get(String(sessionId ?? ""));
      throw sessionLost(reason ? `Session ${shortId(sessionId)} ended (${reason}).` : "That session does not exist (unknown id, or the plugin restarted).");
    },
    /**
     * Runs one action on a session: serialised per session, counted against the action limit, spaced by the minimum
     * interval for writes, and followed by the violation and challenge checks.
     *
     * @param session - From open/find (object)
     * @param options - `{write, signal}` (object)
     * @param task - `async (session) => result` (function)
     * @returns The task's result (Promise)
     */
    run(session, { write = false, signal } = {}, task) {
      return session.queue.run(async () => {
        if (session.ended) throw sessionLost(`Session ${shortId(session.id)} ended (${tombstones.get(session.id) ?? "closed"}).`);
        if (signal?.aborted) throw cancelled();
        touch(session);
        if (write) await countAction(session, settings, (reason) => endSession(session, reason), timers);
        try {
          const result = await Promise.race([task(session), abortPromise(signal)]);
          // A click can open a window or start a navigation a moment later; a short fixed pause lets the guards see it.
          if (write) await new Promise((resolve) => timers.setTimeout(resolve, SETTLE_AFTER_WRITE_MS));
          await assertSessionHealthy(session, (reason) => endSession(session, reason));
          return result;
        } catch (taskError) {
          throw await translateFailure(session, taskError, (reason) => endSession(session, reason));
        } finally {
          touch(session);
        }
      });
    },
    async close(sessionId, reason = "closed") {
      const session = sessions.get(String(sessionId ?? ""));
      if (!session) return false;
      await session.queue.run(() => endSession(session, reason));
      return true;
    },
    async closeAll() {
      await Promise.all([...sessions.values()].map((session) => endSession(session, "plugin shutdown")));
    },
    count: () => sessions.size,
  };
}

function shortId(sessionId) {
  return String(sessionId).slice(0, 8);
}

async function countAction(session, settings, end, timers) {
  if (session.actionCount >= settings.maxActions) {
    await end(`action limit of ${settings.maxActions} reached`);
    throw limitReached(`Session ${shortId(session.id)} reached ${settings.maxActions} actions (BROWSER_AUTOMATION_MAX_ACTIONS) and was closed`);
  }
  session.actionCount += 1;
  const waitMs = session.lastWriteAt + settings.minActionIntervalMs - Date.now();
  // A fixed, deterministic politeness gap between writes; never randomised.
  if (waitMs > 0) await new Promise((resolve) => timers.setTimeout(resolve, waitMs));
  session.lastWriteAt = Date.now();
}

function abortPromise(signal) {
  if (!signal) return new Promise(() => {});
  const describe = () => (signal.reason?.name === "TimeoutError" ? timeoutError("The action did not finish within the operation's time limit") : cancelled());
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(describe());
    else signal.addEventListener("abort", () => reject(describe()), { once: true });
  });
}

async function assertSessionHealthy(session, end) {
  const violation = takeSessionViolation(session);
  if (violation) throw await violationToError(violation, end);
  if (session.page.isClosed()) {
    await end("the page was closed");
    throw sessionLost(`The page of session ${shortId(session.id)} was closed.`);
  }
  await assertNoChallenge(session);
}

async function translateFailure(session, taskError, end) {
  const violation = takeSessionViolation(session);
  if (violation) return violationToError(violation, end);
  if (taskError instanceof PluginError) return taskError;
  if (session.page.isClosed()) {
    await end("the page was closed");
    return sessionLost(`The page of session ${shortId(session.id)} was closed.`);
  }
  return taskError;
}

// What the guards recorded since the last check, most serious first.
function takeSessionViolation(session) {
  const rateLimit = session.rateLimitedBy;
  if (rateLimit) {
    session.rateLimitedBy = null;
    return { kind: "rate_limited", ...rateLimit };
  }
  const ours = session.policy.takeViolation();
  if (ours) {
    // The request guard saw the same refusal as a generic one; report it once, with the real kind.
    session.reportedGuardViolation = true;
    return ours;
  }
  const guardViolation = session.guard.report().navigationViolation;
  if (guardViolation && !session.reportedGuardViolation) {
    session.reportedGuardViolation = true;
    return { kind: "host", url: guardViolation.url, reason: guardViolation.reason };
  }
  const blockedHosts = session.proxy.stats().blockedHosts;
  const blockedHop = session.guard.report().navigationUrls.find((navigationUrl) => blockedHosts.has(hostnameOf(navigationUrl)));
  if (blockedHop && !session.reportedProxyBlock) {
    session.reportedProxyBlock = true;
    return { kind: "host", url: blockedHop, reason: "an internal host" };
  }
  if (session.popupBlocked.length > 0) {
    const popup = session.popupBlocked.shift();
    return { kind: "popup", url: popup.url, reason: popup.reason };
  }
  return null;
}

async function violationToError(violation, end) {
  if (violation.kind === "limit") {
    await end("navigation rate limit");
    return limitReached(`The page tried to navigate to ${shortenUrl(violation.url)}: ${violation.reason}. The session was closed.`);
  }
  if (violation.kind === "rate_limited") {
    await end("rate limited by the site (429)");
    return rateLimited(`The site answered 429 Too Many Requests${violation.retryAfter ? ` (Retry-After: ${violation.retryAfter})` : ""}. The session was closed; wait before trying again.`);
  }
  if (violation.kind === "popup") return permissionDenied(`A new window to ${shortenUrl(violation.url)} was closed: ${violation.reason}`);
  if (violation.kind === "robots") return permissionDenied(`The page led to ${shortenUrl(violation.url)}, which robots.txt refuses. Set BROWSER_AUTOMATION_RESPECT_ROBOTS=0 to ignore robots.txt on a site you own.`);
  return permissionDenied(`The page led to ${shortenUrl(violation.url)}, which is refused: ${violation.reason}. The page stayed where it was.`);
}

async function assertNoChallenge(session) {
  const outcome = await evaluateInIsolatedWorld(session.page, detectChallengeInPage, undefined, { timeoutMs: 4000 }).catch(() => null);
  if (outcome?.detected) throw challengeDetected(`Stopped: ${outcome.reason}.`);
}

async function buildSession(dependencies) {
  const { settings, hostGuard, browserHost, startProxy, robotsChecker, rateLimiter } = dependencies;
  const proxy = await startProxy({ hostGuard, maxResponseBytes: settings.maxDownloadBytes, pluginName: "browser-automation" });
  try {
    const policy = createNavigationPolicy({ allowlist: settings.allowlist, robotsChecker, rateLimiter });
    const guard = createRequestGuard({
      hostGuard,
      robotsChecker: policy,
      skippedResourceTypes: [],
      maxRequests: MAX_REQUESTS_PER_PAGE,
      navigationTimeoutMs: 30000,
      pluginName: "browser-automation",
      keepPageOnRefusal: true,
    });
    const context = await browserHost.newContext(buildContextOptions({ proxy, userAgent: await dependencies.resolveUserAgent() }));
    const session = createSessionRecord({ context, proxy, policy, guard, allowlist: settings.allowlist });
    try {
      await context.addInitScript(hardenScopeInPage, buildHardeningArgument({ allowedWebSocketHosts: websocketHostPatterns(settings.allowlist) }));
      await context.route("**/*", guard.handleRoute);
      await context.route("**/*", createNavigationRoute(policy));
      if (settings.strictSubresources) await context.route("**/*", createSubresourceRoute(settings.allowlist, session));
      session.page = await context.newPage();
      guard.watchPage(session.page);
      wirePage(session);
      session.liveView = await startLiveView(session.page, { directory: settings.liveViewDirectory, frameName: buildFrameName(null), logPrefix: "[browser-automation]" });
      return session;
    } catch (setupError) {
      await closeWithTimeout(context, "context");
      throw setupError;
    }
  } catch (buildError) {
    await proxy.close().catch(() => {});
    throw buildError;
  }
}

function createSessionRecord({ context, proxy, policy, guard, allowlist }) {
  return {
    id: randomBytes(SESSION_ID_BYTES).toString("hex"),
    context,
    proxy,
    policy,
    guard,
    allowlist,
    page: null,
    liveView: null,
    refs: new Map(),
    actionCount: 0,
    lastWriteAt: 0,
    ended: false,
    idleTimer: null,
    durationTimer: null,
    rateLimitedBy: null,
    reportedGuardViolation: false,
    reportedProxyBlock: false,
    popupBlocked: [],
    openStatus: null,
    queue: createSerialQueue(),
    createdAt: Date.now(),
  };
}

function wirePage(session) {
  const { page, context } = session;
  // New windows never become part of the session: the allowlist check cannot follow them, so they are closed.
  context.on("page", (newPage) => {
    if (newPage === page) return;
    session.popupBlocked.push({ url: newPage.url(), reason: "browser-automation works in one window per session; popups are closed" });
    newPage.close().catch(() => {});
  });
  // alert/confirm/prompt are dismissed, beforeunload accepted, so a dialog can never freeze the session.
  page.on("dialog", (dialog) => (dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => {}));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) session.refs.clear();
  });
  page.on("response", (response) => {
    if (response.status() !== 429 || !isMainFrameNavigation(response.request())) return;
    session.rateLimitedBy ??= { url: response.url(), retryAfter: response.headers()["retry-after"] ?? null };
  });
}

// Runs before the request guard (later routes win). The guard identifies main-frame navigations through
// `request.frame()`, which is not available for the first request of a popup: that request would be treated as
// a sub-resource and slip past the allowlist. Here every top-level navigation, popups included, is decided first,
// and a refused one is answered with an empty 204 so the page that asked stays where it is.
function createNavigationRoute(policy) {
  return async (route) => {
    const request = route.request();
    if (!request.isNavigationRequest() || !isHttpUrl(request.url())) return route.fallback().catch(() => {});
    let isSubframe = false;
    try {
      isSubframe = request.frame().parentFrame() !== null;
    } catch {
      isSubframe = false;
    }
    if (isSubframe) return route.fallback().catch(() => {});
    if (await policy.isAllowed(request.url())) return route.fallback().catch(() => {});
    return route.fulfill({ status: 204 }).catch(() => {});
  };
}

function createSubresourceRoute(allowlist, session) {
  return async (route) => {
    const request = route.request();
    const requestHost = hostnameOf(request.url());
    if (!requestHost || isMainFrameNavigation(request) || isHostAllowed(allowlist, requestHost)) return route.fallback().catch(() => {});
    return route.abort("blockedbyclient").catch(() => {});
  };
}

async function navigateFirst(session, target, request, operationSignal) {
  session.actionCount += 1;
  session.lastWriteAt = Date.now();
  try {
    const response = await session.page.goto(target.href, { waitUntil: request.waitUntil, timeout: request.timeoutMs });
    session.openStatus = response?.status() ?? null;
  } catch (navigationError) {
    const violation = takeSessionViolation(session);
    if (violation) throw await violationToError(violation, async () => {});
    throw classifyNavigationError(navigationError, target.href, session);
  }
  if (operationSignal.aborted) throw cancelled();
  const violation = takeSessionViolation(session);
  if (violation) throw await violationToError(violation, async () => {});
  await assertNoChallenge(session);
}

/**
 * Maps a failed `page.goto` to a plugin error.
 *
 * @param navigationError - Error from Playwright (Error)
 * @param url - URL that was requested (string)
 * @param session - Session record, for the download-cap check (object)
 * @returns PluginError
 */
export function classifyNavigationError(navigationError, url, session) {
  if (navigationError instanceof PluginError) return navigationError;
  const message = String(navigationError?.message ?? navigationError);
  if (/Download is starting/i.test(message)) return invalidInput(`${shortenUrl(url)} starts a file download; downloads are disabled`);
  if (session?.proxy?.stats().budgetExceeded) return invalidInput(`${shortenUrl(url)} exceeded the download cap (BROWSER_AUTOMATION_MAX_DOWNLOAD_MB)`);
  if (/ERR_NAME_NOT_RESOLVED/.test(message)) return notFound(`Host of ${shortenUrl(url)} does not resolve`);
  if (navigationError?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(message)) return timeoutError(`${shortenUrl(url)} did not load in time`);
  const networkCode = /net::(ERR_[A-Z_]+)/.exec(message)?.[1];
  if (networkCode) return networkError(`Loading ${shortenUrl(url)} failed: ${networkCode}`);
  return new PluginError(`Loading ${shortenUrl(url)} failed: ${message.split("\n")[0]}`, { kind: "browser_error" });
}

/**
 * Browser context options for one session (no downloads, no service workers, nothing persisted). Every connection,
 * loopback included, goes through the session's proxy with its credentials.
 *
 * @param options - `{proxy: {url, credentials}, userAgent}` (object)
 * @returns Playwright `newContext` options (object)
 */
export function buildContextOptions({ proxy, userAgent }) {
  return {
    proxy: { server: proxy.url, bypass: PROXY_BYPASS_RULES, username: proxy.credentials.username, password: proxy.credentials.password },
    acceptDownloads: false,
    serviceWorkers: "block",
    javaScriptEnabled: true,
    ignoreHTTPSErrors: false,
    bypassCSP: false,
    permissions: [],
    locale: "en-US",
    userAgent,
    viewport: { width: 1280, height: 800 },
  };
}

/**
 * Host patterns a page's `wss:` WebSocket may reach: the owner's allowlist in the page-hardening format.
 *
 * @param allowlist - From parseAllowedDomains (object)
 * @returns Exact hosts and `*.suffix` patterns (string[])
 */
export function websocketHostPatterns(allowlist) {
  return [...allowlist.exact, ...allowlist.wildcardSuffixes.map((suffix) => `*.${suffix}`)];
}

function createSerialQueue() {
  let tail = Promise.resolve();
  return {
    run(task) {
      const result = tail.then(task);
      tail = result.then(() => {}, () => {});
      return result;
    },
  };
}

function combineSignals(callerSignal, timeoutSignal) {
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

