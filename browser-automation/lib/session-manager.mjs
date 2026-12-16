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
import { cancelled, challengeDetected, invalidInput, limitReached, networkError, notFound, permissionDenied, rateLimited, runStep, sessionExpired, sessionLost, timeoutError } from "./errors.mjs";
import { startLiveView, buildFrameName } from "./live-view.mjs";
import { createNavigationPolicy } from "./navigation-policy.mjs";
import { assertUrlAllowed, isHostAllowed, restrictAllowlist } from "./allowlist.mjs";
import { buildHardeningArgument, hardenScopeInPage } from "./page-hardening.mjs";
import { evaluateInIsolatedWorld } from "./page-reader.mjs";
import { detectChallengeInPage, detectPasswordFormInPage } from "./page-scripts.mjs";
import { parseSessionKey } from "./profile-crypto.mjs";
import { assertProfileName } from "./profile-store.mjs";
import { createNetworkRecorder } from "./network-recorder.mjs";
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
 * @param dependencies - `{settings, hostGuard, browserHost, profileStore, startProxy, robotsChecker, rateLimiter, resolveUserAgent, timers, now}` (object)
 * @returns `{open(request), find(sessionId), run(session, options, task), close(sessionId, reason, options), closeAll(), count()}` (object)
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
    await session.closeContext();
    await session.proxy.close().catch(() => {});
    // The profile is free only once its browser context is gone.
    await session.profile?.release().catch(() => {});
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
      // A saved login is loaded (and locked) before anything is launched; it is released again on every failure path.
      const profile = request.profile === undefined ? null : await loadProfile(dependencies, request.profile, target);
      let session = null;
      try {
        await dependencies.hostGuard.assertPublicHost(target.hostname, { signal: operationSignal });
        // robots.txt is a crawler rule: it applies to anonymous sessions, not to a person's own logged-in session.
        if (dependencies.robotsChecker && !profile) await dependencies.robotsChecker.assertAllowed(target.href, { signal: operationSignal });
        session = await buildSession(dependencies, { profile, headed: request.headed === true, highlight: request.highlight === true, captureNetwork: request.captureNetwork ?? null });
      } catch (setupError) {
        await profile?.release().catch(() => {});
        throw setupError;
      }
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
    /**
     * Navigates a live session to another page. Runs inside `run` (the session's queue), with the same gates as `open`:
     * allowlist, public-host check, robots.txt (anonymous sessions only), navigation rate and challenge detection.
     *
     * @param session - From find (object)
     * @param request - `{url, waitUntil, timeoutMs, signal}` (object)
     * @returns Nothing; the HTTP status is left in `session.openStatus` (Promise<void>)
     */
    async navigate(session, request) {
      const target = parseNavigableUrl(request.url);
      assertUrlAllowed(settings.allowlist, target.href);
      const operationSignal = combineSignals(request.signal, AbortSignal.timeout(request.timeoutMs + 25000));
      await dependencies.hostGuard.assertPublicHost(target.hostname, { signal: operationSignal });
      if (dependencies.robotsChecker && !session.profile) await dependencies.robotsChecker.assertAllowed(target.href, { signal: operationSignal });
      await navigateFirst(session, target, request, operationSignal);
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
    /**
     * Ends a session. A session with a saved login writes its cookies back first (unless `saveProfile` is false).
     *
     * @param sessionId - Session id (string)
     * @param reason - Why it ended, for `session_lost` messages (string)
     * @param options - `{saveProfile}` (object, optional)
     * @returns `{wasOpen, profile, saved, notSavedReason}` (Promise<object>)
     */
    async close(sessionId, reason = "closed", { saveProfile = true } = {}) {
      const session = sessions.get(String(sessionId ?? ""));
      if (!session) return { wasOpen: false, profile: null, saved: false, notSavedReason: null };
      const outcome = { wasOpen: true, profile: session.profile?.name ?? null, saved: false, notSavedReason: null };
      await session.queue.run(async () => {
        try {
          if (session.profile && saveProfile) Object.assign(outcome, await saveSessionProfile(session, dependencies));
          else if (session.profile) outcome.notSavedReason = "save_profile is false";
        } finally {
          await endSession(session, reason);
        }
      });
      return outcome;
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
export function takeSessionViolation(session) {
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

/**
 * Builds a browser session: egress proxy, navigation gate, one browser context with the page hardening and routes, one
 * page. Used for automation sessions (headless, optionally with a saved login) and for login windows (visible, for a
 * person; no live view, no robots.txt).
 *
 * @param dependencies - The session manager's dependencies (object)
 * @param options - `{profile, mode, headed, highlight, captureNetwork}`: `profile` from loadProfile or null; `mode` `"automation"` (default), `"login"` or `"record"` (a visible recording window); `headed` makes an automation session visible (a test run a person watches); `highlight` marks the element of each write action; `captureNetwork` (from parseCaptureNetwork) starts a request summary for those hosts, read by `network_log` (object, optional)
 * @returns The session record (Promise<object>)
 */
export async function buildSession(dependencies, { profile = null, mode = "automation", headed = false, highlight = false, captureNetwork = null } = {}) {
  const { settings, hostGuard, browserHost, startProxy, rateLimiter } = dependencies;
  const isLogin = mode === "login";
  // A recording window is visible like a login window, but the plugin watches it (and only it) through the recorder.
  const isHeaded = isLogin || mode === "record" || headed;
  const allowlist = profile ? restrictAllowlist(settings.allowlist, profile.allowedDomains) : settings.allowlist;
  const robotsChecker = profile || isLogin ? null : dependencies.robotsChecker;
  const proxy = await startProxy({ hostGuard, maxResponseBytes: settings.maxDownloadBytes, pluginName: "browser-automation" });
  try {
    const policy = createNavigationPolicy({ allowlist, robotsChecker, rateLimiter });
    const network = captureNetwork && !isLogin ? createNetworkRecorder({ capture: captureNetwork }) : null;
    const guard = createRequestGuard({
      hostGuard: network ? withRefusalNotes(hostGuard, network) : hostGuard,
      robotsChecker: policy,
      skippedResourceTypes: [],
      maxRequests: MAX_REQUESTS_PER_PAGE,
      navigationTimeoutMs: 30000,
      pluginName: "browser-automation",
      keepPageOnRefusal: true,
    });
    const contextOptions = buildContextOptions({ proxy, userAgent: await dependencies.resolveUserAgent(), storageState: profile?.storageState });
    const handle = isHeaded ? await browserHost.newHeadedContext(contextOptions) : null;
    // A saved state Chromium cannot load is reported without Playwright's text, which could quote what is in it.
    const context = handle ? handle.context : await browserHost.newContext(contextOptions).catch((contextError) => {
      if (!profile || contextError instanceof PluginError) throw contextError;
      throw runStepFailure("restore the saved login", "the saved state could not be loaded; run `login` again");
    });
    const session = createSessionRecord({ context, proxy, policy, guard, allowlist, profile, network });
    session.closeContext = handle ? () => handle.close() : () => closeWithTimeout(context, "context");
    try {
      await context.addInitScript(hardenScopeInPage, buildHardeningArgument({ allowedWebSocketHosts: websocketHostPatterns(allowlist) }));
      network?.attach(context);
      await context.route("**/*", guard.handleRoute);
      await context.route("**/*", createNavigationRoute(policy, network));
      if (settings.strictSubresources) await context.route("**/*", createSubresourceRoute(allowlist, network));
      session.page = await context.newPage();
      guard.watchPage(session.page);
      if (isLogin) wireLoginWindow(session);
      else if (mode === "record") wirePage(session);
      else {
        wirePage(session);
        session.highlight = highlight;
        session.headed = headed;
        // A visible window needs no live view: the person looks at the window.
        if (!headed) session.liveView = await startLiveView(session.page, { directory: settings.liveViewDirectory, frameName: buildFrameName(null), logPrefix: "[browser-automation]" });
      }
      return session;
    } catch (setupError) {
      await session.closeContext();
      throw setupError;
    }
  } catch (buildError) {
    await proxy.close().catch(() => {});
    throw buildError;
  }
}

/**
 * Loads and locks the saved login a session will use.
 *
 * @param dependencies - `{settings, profileStore}` (object)
 * @param name - Profile name from the arguments (string)
 * @param target - The page `open` goes to, from parseNavigableUrl (object)
 * @returns `{name, allowedDomains, loginUrl, storageState, release, expired}` (Promise<object>)
 * @throws PluginError - `setup_required` (no key), `not_found` (no such profile), `permission_denied` (host outside the profile's domains),
 *   `browser_error` (profile in use, or the file cannot be decrypted)
 */
export async function loadProfile({ settings, profileStore }, name, target) {
  assertProfileName(name);
  const key = parseSessionKey(settings.sessionKey);
  const release = await profileStore.lock(name);
  try {
    const stored = await profileStore.read(name, key);
    if (!stored) throw notFound(`Profile "${name}" does not exist yet: run the \`login\` operation for it first`);
    if (!isHostAllowed(stored.allowedDomains, target.hostname)) {
      const bound = [...stored.allowedDomains.exact, ...stored.allowedDomains.wildcardSuffixes.map((suffix) => `*.${suffix}`)].join(", ");
      throw permissionDenied(`Profile "${name}" was saved for ${bound || "no domain"}, and ${target.hostname} is not one of them. A saved login is never used on another site; run \`login\` for this one.`);
    }
    return { name, allowedDomains: stored.allowedDomains, loginUrl: stored.loginUrl, storageState: stored.storageState, release, expired: false };
  } catch (loadError) {
    await release().catch(() => {});
    throw loadError;
  }
}

/** Writes a session's cookies back to its profile, unless the login looks lost (then the older state is kept). */
async function saveSessionProfile(session, { settings, profileStore }) {
  const { profile } = session;
  if (profile.expired) return { saved: false, notSavedReason: "the saved login had expired, so nothing was written" };
  const form = await evaluateInIsolatedWorld(session.page, detectPasswordFormInPage, undefined, { timeoutMs: 4000 }).catch(() => null);
  if (form?.visible) return { saved: false, notSavedReason: "the page shows a login form, so the earlier saved login was kept" };
  const key = parseSessionKey(settings.sessionKey);
  let storageState;
  try {
    storageState = await session.context.storageState();
  } catch (stateError) {
    throw runStepFailure("read the session's cookies", stateError);
  }
  await profileStore.write(profile.name, key, { allowedDomains: profile.allowedDomains, loginUrl: profile.loginUrl, storageState });
  return { saved: true, notSavedReason: null };
}

function runStepFailure(stepName, cause) {
  return new PluginError(`Browser step \`${stepName}\` failed: ${String(cause?.message ?? cause).split("\n")[0]}`, { kind: "browser_error" });
}

// A saved login that the site no longer accepts shows up as a redirect to the login page recorded at login, or as a
// visible password field. This is a heuristic: it cannot see every site's logged-out state.
async function assertStillLoggedIn(session, target) {
  const { profile } = session;
  const finalUrl = new URL(session.page.url());
  const wantedPath = new URL(target.href).pathname;
  const login = profile.loginUrl;
  const sentToLogin = login !== null && finalUrl.host === login.host && finalUrl.pathname === login.path && !(new URL(target.href).host === login.host && wantedPath === login.path);
  const form = sentToLogin ? null : await evaluateInIsolatedWorld(session.page, detectPasswordFormInPage, undefined, { timeoutMs: 4000 }).catch(() => null);
  if (sentToLogin || form?.visible) {
    profile.expired = true;
    throw sessionExpired(profile.name);
  }
}

// The shared request guard refuses a host through `assertPublicHost`; the network log learns the reason from here, so a
// request it aborts shows up as `blocked` with the guard's own words.
function withRefusalNotes(hostGuard, network) {
  return {
    ...hostGuard,
    assertPublicHost: async (hostname, options) => {
      try {
        return await hostGuard.assertPublicHost(hostname, options);
      } catch (refusal) {
        network.noteRefusal(hostname, refusal?.message ?? String(refusal));
        throw refusal;
      }
    },
  };
}

function createSessionRecord({ context, proxy, policy, guard, allowlist, profile, network = null }) {
  return {
    network,
    profile,
    closeContext: async () => {},
    id: randomBytes(SESSION_ID_BYTES).toString("hex"),
    context,
    proxy,
    policy,
    guard,
    allowlist,
    page: null,
    liveView: null,
    highlight: false,
    headed: false,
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

// A login window belongs to a person: dialogs are theirs to answer, nothing is read from the page, and a window the
// page opens (a popup, "sign in with ..." in a new window) is closed, because the allowlist cannot follow it.
function wireLoginWindow(session) {
  const { page, context } = session;
  context.on("page", (newPage) => {
    if (newPage !== page) newPage.close().catch(() => {});
  });
}

// Runs before the request guard (later routes win). The guard identifies main-frame navigations through
// `request.frame()`, which is not available for the first request of a popup: that request would be treated as
// a sub-resource and slip past the allowlist. Here every top-level navigation, popups included, is decided first,
// and a refused one is answered with an empty 204 so the page that asked stays where it is.
function createNavigationRoute(policy, network) {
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
    network?.noteBlocked(request, { url: request.url(), reason: "navigation refused: host not allowed, disallowed by robots.txt, or over the navigation rate limit" });
    return route.fulfill({ status: 204 }).catch(() => {});
  };
}

function createSubresourceRoute(allowlist, network) {
  return async (route) => {
    const request = route.request();
    const requestHost = hostnameOf(request.url());
    if (!requestHost || isMainFrameNavigation(request) || isHostAllowed(allowlist, requestHost)) return route.fallback().catch(() => {});
    network?.noteBlocked(request, { url: request.url(), reason: `host ${requestHost} is not in BROWSER_AUTOMATION_ALLOWED_DOMAINS (BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1 limits sub-requests to the allowlist)` });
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
  if (session.profile) await assertStillLoggedIn(session, target);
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
 * @param options - `{proxy: {url, credentials}, userAgent, storageState}`; `storageState` (cookies and localStorage of a saved login) is optional (object)
 * @returns Playwright `newContext` options (object)
 */
export function buildContextOptions({ proxy, userAgent, storageState }) {
  return {
    ...(storageState ? { storageState } : {}),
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
  // A session narrowed to a profile's domains only lets those through; a wildcard is judged on a sample subdomain.
  const exact = allowlist.exact.filter((host) => isHostAllowed(allowlist, host));
  const wildcards = allowlist.wildcardSuffixes.filter((suffix) => isHostAllowed(allowlist, `probe.${suffix}`));
  return [...exact, ...wildcards.map((suffix) => `*.${suffix}`)];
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

