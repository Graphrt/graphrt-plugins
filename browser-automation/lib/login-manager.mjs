/**
 * The login window: a VISIBLE Chromium in which a person logs in once, by hand.
 *
 * `start` opens the window on an allowlisted page and returns; the plugin then does nothing with the page. It does not
 * read, record, screenshot or stream it, and it never sees what is typed: the only thing taken from it is the
 * browser's cookie jar and localStorage (Playwright `storageState`), once, when the person closes the window or the time
 * is up. That state is encrypted and written to the profile (profile-store.mjs). The window runs behind the same
 * allowlist, egress proxy and page hardening as a session; windows the page opens are closed.
 *
 * Only one login window exists at a time, and it holds the profile's lock while it is open.
 */
import { randomBytes } from "node:crypto";
import { assertUrlAllowed } from "./allowlist.mjs";
import { limitReached, permissionDenied } from "./errors.mjs";
import { parseSessionKey } from "./profile-crypto.mjs";
import { assertProfileName, summarizeStorageState } from "./profile-store.mjs";
import { buildSession, classifyNavigationError } from "./session-manager.mjs";
import { parseNavigableUrl, shortenUrl } from "./url-policy.mjs";

export const LOGIN_PAGE_TIMEOUT_MS = 30000;
const SNAPSHOT_DEBOUNCE_MS = 700;
const CAPTURE_TIMEOUT_MS = 5000;

/**
 * Creates the login manager.
 *
 * @param dependencies - What buildSession needs, plus `profileStore`, `log` and `timers` (object)
 * @returns `{start(request), status(profile), closeAll()}` (object)
 */
export function createLoginManager(dependencies) {
  const { settings, profileStore, hostGuard, log, timers = globalThis } = dependencies;
  let active = null;
  const lastOutcomes = new Map();

  const finish = async (login, reason) => {
    if (login.done) return login.finished;
    login.done = true;
    timers.clearTimeout(login.timeoutTimer);
    timers.clearTimeout(login.snapshotTimer);
    const outcome = await saveLoginState(login, reason);
    // Recorded as soon as the file is written, so `session_status` never shows a saved file without its outcome.
    lastOutcomes.set(login.profile, { ...outcome, at: new Date().toISOString() });
    await login.session.closeContext().catch(() => {});
    await login.session.proxy.close().catch(() => {});
    await login.release().catch(() => {});
    active = null;
    log.record({ op: "login_finish", session: login.id, profile: login.profile, url: login.loginPageUrl, result: outcome.saved ? "saved" : outcome.status, durationMs: Date.now() - login.startedAt });
    login.resolveFinished(outcome);
    return outcome;
  };

  const saveLoginState = async (login, reason) => {
    try {
      if (login.discard) return { saved: false, status: "failed", reason: "the login page could not be opened, so nothing was saved" };
      const state = (await captureState(login)) ?? login.lastState;
      if (!state || (state.cookies.length === 0 && state.origins.length === 0)) {
        return { saved: false, status: "closed_without_login", reason: `the window ${reason} before the browser stored anything, so nothing was saved` };
      }
      await profileStore.write(login.profile, login.key, { allowedDomains: settings.allowlist, loginUrl: login.loginUrl, storageState: state });
      const summary = summarizeStorageState(state);
      return { saved: true, status: "saved", reason, cookies: summary.cookies, domains: summary.domains };
    } catch (saveError) {
      return { saved: false, status: "failed", reason: String(saveError?.message ?? saveError).split("\n")[0].slice(0, 300) };
    }
  };

  return {
    /**
     * Opens the login window.
     *
     * @param request - `{profile, url, timeoutMs, waitMs, signal}` (object)
     * @returns The outcome when the window finished within `waitMs`, otherwise `{saved: false, status: "waiting_for_login"}` (Promise<object>)
     * @throws PluginError - `setup_required`, `permission_denied`, `limit_reached` (a window is open), `browser_error` (profile in use, no display)
     */
    async start(request) {
      const profile = assertProfileName(request.profile);
      const key = parseSessionKey(settings.sessionKey);
      const target = parseNavigableUrl(request.url);
      assertUrlAllowed(settings.allowlist, target.href);
      if (active) throw limitReached(`A login window is already open for profile "${active.profile}"; finish it (close its window) first`);
      active = { profile, starting: true };
      let login;
      try {
        await hostGuard.assertPublicHost(target.hostname, { signal: request.signal });
        const release = await profileStore.lock(profile);
        try {
          const session = await buildSession(dependencies, { mode: "login" });
          login = createLogin({ profile, key, target, session, release });
        } catch (setupError) {
          await release().catch(() => {});
          throw setupError;
        }
      } catch (startError) {
        active = null;
        throw startError;
      }
      active = login;
      wireLogin(login, { finish, timers, timeoutMs: request.timeoutMs });
      log.record({ op: "login", session: login.id, profile, url: target.href, result: "ok", durationMs: 0 });
      try {
        await login.session.page.goto(target.href, { waitUntil: "load", timeout: LOGIN_PAGE_TIMEOUT_MS });
      } catch (navigationError) {
        const refusal = login.session.policy.takeViolation();
        await closeWithoutSaving(login, finish);
        if (refusal) throw permissionDenied(`The login page led to ${shortenUrl(refusal.url)}, which is refused: ${refusal.reason}`);
        throw classifyNavigationError(navigationError, target.href, login.session);
      }
      const waited = await waitForFinish(login, request.waitMs ?? 0, timers);
      if (waited) return { profile, ...waited };
      return { profile, saved: false, status: "waiting_for_login", timeout_seconds: Math.round(request.timeoutMs / 1000) };
    },
    /** What `session_status` reports about login windows. */
    status(profile) {
      return { inProgress: active?.profile === profile && !active.starting, last: lastOutcomes.get(profile) ?? null };
    },
    /** Plugin shutdown: a window that is still open is saved as if it had been closed, then closed. */
    async closeAll() {
      if (active && !active.starting) await finish(active, "was closed because the plugin stopped");
    },
  };
}

function createLogin({ profile, key, target, session, release }) {
  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  return {
    id: randomBytes(16).toString("hex"),
    profile,
    key,
    session,
    release,
    loginUrl: { host: new URL(target.href).host, path: new URL(target.href).pathname },
    loginPageUrl: target.href,
    startedAt: Date.now(),
    lastState: null,
    discard: false,
    done: false,
    finished,
    resolveFinished,
    timeoutTimer: null,
    snapshotTimer: null,
  };
}

function wireLogin(login, { finish, timers, timeoutMs }) {
  const { page, context } = login.session;
  const scheduleSnapshot = () => {
    timers.clearTimeout(login.snapshotTimer);
    login.snapshotTimer = timers.setTimeout(async () => {
      // A fallback copy kept in memory only: if the browser is killed, the last good cookie jar is still there.
      const state = await context.storageState().catch(() => null);
      if (state && !login.done) login.lastState = state;
    }, SNAPSHOT_DEBOUNCE_MS);
    login.snapshotTimer.unref?.();
  };
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) scheduleSnapshot();
  });
  page.on("close", () => void finish(login, "was closed"));
  context.on("close", () => void finish(login, "was closed"));
  login.timeoutTimer = timers.setTimeout(() => void finish(login, `reached its ${Math.round(timeoutMs / 1000)} s time limit`), timeoutMs);
  login.timeoutTimer.unref?.();
}

// The outcome when the window finishes within `waitMs`, otherwise null (the window stays open).
async function waitForFinish(login, waitMs, timers) {
  if (waitMs <= 0) return login.done ? login.finished : null;
  let timer;
  const expired = new Promise((resolve) => {
    timer = timers.setTimeout(resolve, waitMs, null);
  });
  try {
    return await Promise.race([login.finished, expired]);
  } finally {
    timers.clearTimeout(timer);
  }
}

async function captureState(login) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([login.session.context.storageState().catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// The first page failed to load: the window is closed and nothing is saved (an earlier saved login stays as it was).
async function closeWithoutSaving(login, finish) {
  login.discard = true;
  await finish(login, "failed to open");
}
