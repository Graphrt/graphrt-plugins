/**
 * Process-wide pacing for Google Maps searches.
 *
 * The plugin process lives across many tool calls and nodes, so this module-level state is what stops an
 * agent loop (or a workflow in a loop) from hammering Google:
 * - two searches start at least `minIntervalMs` apart (the later one waits, it does not fail);
 * - after Google showed a CAPTCHA, new searches are refused for `blockedCooldownMs` with a clear
 *   `blocked` error instead of making the block worse.
 *
 * Free of Playwright; the clock and the sleep are injectable for tests.
 */
import { PluginError } from "../graphrt-plugin.mjs";

export const DEFAULT_MIN_INTERVAL_MS = 5000;
export const DEFAULT_BLOCKED_COOLDOWN_MS = 600000;

/**
 * Creates a pacing guard.
 *
 * @param options - Optional settings
 * @param options.now - Clock in ms (() => number, default Date.now)
 * @param options.sleep - Waits for `ms` and rejects when `signal` aborts ((ms, signal) => Promise<void>)
 * @param options.minIntervalMs - Minimum gap between two search starts (number)
 * @param options.blockedCooldownMs - Refusal period after a CAPTCHA (number)
 * @returns `{acquire(signal), reportBlocked()}`
 */
export function createRateGuard(options = {}) {
  const {
    now = Date.now,
    sleep = abortableSleep,
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    blockedCooldownMs = DEFAULT_BLOCKED_COOLDOWN_MS,
  } = options;
  let nextStartAt = 0;
  let blockedUntil = 0;

  return {
    /**
     * Reserves the next search slot, waiting if the previous search started too recently.
     *
     * @param signal - Aborts the wait (AbortSignal | undefined)
     * @throws PluginError kind `blocked` - While the CAPTCHA cooldown runs
     * @throws PluginError kind `cancelled` - When the signal aborts while waiting
     */
    async acquire(signal) {
      const currentTime = now();
      if (currentTime < blockedUntil) {
        const waitMs = blockedUntil - currentTime;
        throw new PluginError(
          `Google Maps recently showed a CAPTCHA, so new searches are paused for about ${Math.ceil(waitMs / 60000)} more minute(s) to avoid a longer block. Try again later.`,
          { kind: "blocked", retryable: true, retryAfterMs: waitMs },
        );
      }
      const startAt = Math.max(currentTime, nextStartAt);
      nextStartAt = startAt + minIntervalMs; // reserved before waiting, so parallel callers queue up
      if (startAt > currentTime) await sleep(startAt - currentTime, signal);
    },

    /** Records that Google showed a CAPTCHA: later searches are refused until the cooldown ends. */
    reportBlocked() {
      blockedUntil = now() + blockedCooldownMs;
    },
  };
}

function abortableSleep(delayMs, signal) {
  return new Promise((resolve, reject) => {
    const cancelledError = () => new PluginError("Search cancelled", { kind: "cancelled" });
    if (signal?.aborted) return reject(cancelledError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
