/**
 * Reads events from a session's buffer, optionally waiting for them: the log reaches the plugin a moment after the
 * tap that caused it.
 */
import { cancelled } from "./errors.mjs";

export const MAX_WAIT_SECONDS = 60;
const POLL_INTERVAL_MS = 250;

/**
 * @param session - Session with an `events` buffer (object)
 * @param request - `{cursor, eventName, maxEntries, waitSeconds, minCount, signal, sleep}` (object)
 * @returns The buffer's `read` result (Promise<object>)
 * @throws PluginError kind `cancelled` - When the signal fires while waiting
 */
export async function waitForEvents(session, { cursor, eventName, maxEntries, waitSeconds, minCount, signal, sleep = defaultSleep }) {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    const read = session.events.read({ cursor, eventName, maxEntries: Math.max(maxEntries, minCount) });
    if (read.events.length >= minCount || waitSeconds === 0 || Date.now() >= deadline || session.streamEnded) {
      return maxEntries < read.events.length ? session.events.read({ cursor, eventName, maxEntries }) : read;
    }
    if (signal?.aborted) throw cancelled("Waiting for events");
    await sleep(POLL_INTERVAL_MS, signal);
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
