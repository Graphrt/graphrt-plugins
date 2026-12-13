/**
 * The navigation gate of one session: allowlist, robots.txt and the per-host navigation rate, in one object that
 * has the shape request-guard.mjs expects of a robots checker (`isAllowed(url)`). The guard asks it for every
 * main-frame navigation and every redirect hop BEFORE the request is made, so this is where a page is kept on the
 * owner's domains. Refusals are recorded here with their real kind; the guard itself only knows "refused".
 */
import { hostnameOf } from "./url-policy.mjs";
import { isHostAllowed } from "./allowlist.mjs";

const RATE_WINDOW_MS = 60000;
const VERDICT_REUSE_MS = 5000;

/**
 * Creates a per-client navigation rate tracker (shared by all sessions, so opening many sessions does not
 * multiply the allowance).
 *
 * @param options - `{maxPerMinute, now}` (object)
 * @returns `{tryConsume(host)}` returning false when the host was navigated to too often in the last minute (object)
 */
export function createNavigationRateLimiter({ maxPerMinute, now = Date.now }) {
  const timestampsByHost = new Map();
  return {
    tryConsume(host) {
      const current = now();
      const recent = (timestampsByHost.get(host) ?? []).filter((timestamp) => current - timestamp < RATE_WINDOW_MS);
      if (recent.length >= maxPerMinute) {
        timestampsByHost.set(host, recent);
        return false;
      }
      recent.push(current);
      timestampsByHost.set(host, recent);
      return true;
    },
  };
}

/**
 * Creates the navigation policy for one session.
 *
 * @param options - `{allowlist, robotsChecker, rateLimiter}`; `robotsChecker` is null when robots.txt is ignored (object)
 * @returns `{isAllowed(url), takeViolation(), peekViolation()}`; a violation is `{kind: "domain" | "robots" | "limit", url, reason}` (object)
 */
export function createNavigationPolicy({ allowlist, robotsChecker, rateLimiter, now = Date.now }) {
  let violation = null;
  // The same URL is asked about by the route in session-manager.mjs and by the request guard: one navigation is
  // decided, and counted against the rate limit, once.
  const recentVerdicts = new Map();
  const decide = async (url, options) => {
    const hostname = hostnameOf(url);
    if (!hostname || !isHostAllowed(allowlist, hostname)) return refusal("domain", url, `host ${hostname ?? "(none)"} is not in the allowlist`);
    if (!rateLimiter.tryConsume(hostname)) return refusal("limit", url, `more navigations to ${hostname} than BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE allows`);
    if (robotsChecker && !(await robotsChecker.isAllowed(url, options))) return refusal("robots", url, "disallowed by robots.txt");
    return { allowed: true, violation: null };
  };
  return {
    async isAllowed(url, options) {
      const cached = recentVerdicts.get(url);
      const verdict = cached && now() - cached.at < VERDICT_REUSE_MS ? cached.verdict : await decide(url, options);
      if (verdict !== cached?.verdict) {
        recentVerdicts.set(url, { verdict, at: now() });
        if (recentVerdicts.size > 50) recentVerdicts.delete(recentVerdicts.keys().next().value);
      }
      if (!verdict.allowed) violation ??= verdict.violation;
      return verdict.allowed;
    },
    /** Returns the first refusal since the last call and forgets it. */
    takeViolation() {
      const taken = violation;
      violation = null;
      return taken;
    },
    peekViolation: () => violation,
  };
}

function refusal(kind, url, reason) {
  return { allowed: false, violation: { kind, url, reason } };
}
