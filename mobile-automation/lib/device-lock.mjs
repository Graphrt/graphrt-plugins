/**
 * One device, one job. A lock is a file `<state dir>/locks/<platform>-<device>.lock` created with `wx` (it fails when
 * it exists), so two plugin processes (parallel `graphrt run`s, iterations of a loop) cannot hold the same device.
 * It holds the owner's process id, session and a heartbeat that every action refreshes. A lock whose process is gone
 * or whose heartbeat is older than `staleMs` is stale and is taken over. Asking with `waitMs` queues (polling) until
 * the device is free or the wait is over, then fails with `device_busy`, which says who holds the device.
 */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cancelled, deviceBusy, operationFailed } from "./errors.mjs";

const POLL_INTERVAL_MS = 500;

/**
 * Creates the lock manager.
 *
 * @param options - `{directory, staleMs, now, isProcessAlive, sleep, pid}`; the last four are test overrides (object)
 * @returns `{acquire, peek, list}` (object)
 */
export function createDeviceLocks({ directory, staleMs, now = () => Date.now(), isProcessAlive = defaultIsProcessAlive, sleep = defaultSleep, pid = process.pid }) {
  const lockDirectory = join(directory, "locks");
  const lockPath = (platform, device) => join(lockDirectory, `${platform}-${device.replace(/[^A-Za-z0-9._-]/g, "_")}.lock`);

  async function readLock(path) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      return typeof parsed === "object" && parsed !== null ? parsed : null;
    } catch (readError) {
      if (readError?.code === "ENOENT") return undefined;
      return null;
    }
  }

  const isStale = (lock) => lock === null || !isProcessAlive(lock.pid) || now() - Number(lock.heartbeat_ms) > staleMs;

  return {
    /**
     * Takes the lock of a device.
     *
     * @param request - `{platform, device, session, waitMs, signal}` (object)
     * @returns `{touch(), release()}` (Promise<object>)
     * @throws PluginError kind `device_busy` - When another job holds the device for the whole wait
     */
    async acquire({ platform, device, session, waitMs = 0, signal }) {
      await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
      const path = lockPath(platform, device);
      const startedAt = now();
      for (;;) {
        if (signal?.aborted) throw cancelled("Waiting for the device");
        const owner = { platform, device, session, pid, acquired_at: new Date(now()).toISOString() };
        if (await tryCreate(path, { ...owner, heartbeat_ms: now() })) return buildHandle(path, owner, now);
        const holder = await readLock(path);
        if (holder === undefined) continue;
        if (isStale(holder)) {
          await unlink(path).catch(() => {});
          continue;
        }
        if (now() - startedAt >= waitMs) throw deviceBusy(describeBusy(platform, device, holder, waitMs));
        await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, waitMs - (now() - startedAt))), signal);
      }
    },
    /**
     * @param platform - `android` or `ios` (string)
     * @param device - Device id (string)
     * @returns The live holder `{session, pid, acquired_at}`, or null when the device is free or the lock is stale (Promise<object | null>)
     */
    async peek(platform, device) {
      const holder = await readLock(lockPath(platform, device));
      if (!holder || isStale(holder)) return null;
      return { session: holder.session, pid: holder.pid, acquired_at: holder.acquired_at };
    },
  };
}

async function tryCreate(path, record) {
  try {
    await writeFile(path, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch (writeError) {
    if (writeError?.code === "EEXIST") return false;
    throw operationFailed(`The device lock could not be written (${writeError.code ?? writeError.message})`);
  }
}

function buildHandle(path, owner, now) {
  let isReleased = false;
  return {
    /** Refreshes the heartbeat so the lock is not taken as stale while the session works. */
    async touch() {
      if (isReleased) return;
      await writeFile(path, `${JSON.stringify({ ...owner, heartbeat_ms: now() })}\n`, { mode: 0o600 }).catch(() => {});
    },
    /** Frees the device; a lock someone else took over after it went stale is left alone. */
    async release() {
      if (isReleased) return;
      isReleased = true;
      try {
        const current = JSON.parse(await readFile(path, "utf8"));
        if (current.session === owner.session && current.pid === owner.pid) await unlink(path);
      } catch {
        // Already gone: nothing to free.
      }
    },
  };
}

function describeBusy(platform, device, holder, waitMs) {
  const since = holder.acquired_at ? ` since ${holder.acquired_at}` : "";
  const waited = waitMs > 0 ? ` after waiting ${Math.round(waitMs / 1000)} s` : "";
  return `The ${platform} device ${device} is in use by session ${holder.session ?? "?"} (process ${holder.pid ?? "?"})${since}${waited}. A device runs one job at a time: use another device, close that session, or pass \`lock_wait_seconds\` to queue.`;
}

function defaultIsProcessAlive(processId) {
  if (!Number.isInteger(processId)) return false;
  try {
    process.kill(processId, 0);
    return true;
  } catch (killError) {
    return killError?.code === "EPERM";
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
