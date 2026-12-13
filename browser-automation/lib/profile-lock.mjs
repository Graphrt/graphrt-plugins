/**
 * One lock file per profile, so two sessions (or two plugin processes) never use the same saved login at once: the
 * second one would overwrite the first one's refreshed cookies, and a login window must not race a session.
 *
 * The file `<profile>.lock` holds `<pid> <token>` with a fresh token per acquisition (the same scheme as the
 * whatsapp-web profile lock):
 * - release removes the file only while it still holds this acquisition's token;
 * - a lock of a dead process is taken over, but only if the file is unchanged since it was judged stale;
 * - after creating the file the token is read back, so a lost race is reported instead of two owners.
 */
import { randomUUID } from "node:crypto";
import * as nodeFileSystem from "node:fs/promises";
import { join } from "node:path";
import { PluginError } from "./shared/graphrt-plugin.mjs";

const MAX_TAKEOVER_ATTEMPTS = 3;

/**
 * Takes the lock of a profile.
 *
 * @param directory - The state directory (string)
 * @param profileName - Validated profile name (string)
 * @param options - `{isProcessAlive, fileSystem}`, for tests (object, optional)
 * @returns `release()`, which removes the lock only if this acquisition still holds it (Promise<() => Promise<void>>)
 * @throws PluginError kind `browser_error` - The profile is in use by another live process or session
 */
export async function acquireProfileLock(directory, profileName, { isProcessAlive = checkProcessAlive, fileSystem = nodeFileSystem } = {}) {
  const lock = { path: join(directory, `${profileName}.lock`), token: `${process.pid} ${randomUUID()}`, fileSystem, profileName };
  for (let attempt = 1; attempt <= MAX_TAKEOVER_ATTEMPTS; attempt += 1) {
    if (await tryCreate(lock)) return confirmOwnership(lock);
    const holder = await readIdentity(lock);
    if (!holder) continue;
    if (Number.isInteger(holder.pid) && (holder.pid === process.pid || isProcessAlive(holder.pid))) throw inUse(profileName);
    await removeIfUnchanged(lock, holder);
  }
  throw inUse(profileName);
}

async function tryCreate(lock) {
  try {
    const handle = await lock.fileSystem.open(lock.path, "wx", 0o600);
    try {
      await handle.writeFile(lock.token);
    } finally {
      await handle.close();
    }
    return true;
  } catch (openError) {
    if (openError.code === "EEXIST") return false;
    throw openError;
  }
}

async function confirmOwnership(lock) {
  const content = await lock.fileSystem.readFile(lock.path, "utf8").catch(() => null);
  if (content !== lock.token) throw inUse(lock.profileName);
  return async () => {
    const current = await lock.fileSystem.readFile(lock.path, "utf8").catch(() => null);
    if (current === lock.token) await lock.fileSystem.rm(lock.path, { force: true });
  };
}

async function readIdentity(lock) {
  try {
    const stats = await lock.fileSystem.stat(lock.path);
    const content = await lock.fileSystem.readFile(lock.path, "utf8");
    return { inode: stats.ino, modifiedAtMs: stats.mtimeMs, content, pid: Number.parseInt(content, 10) };
  } catch (readError) {
    if (readError.code === "ENOENT") return null;
    throw readError;
  }
}

async function removeIfUnchanged(lock, staleHolder) {
  const current = await readIdentity(lock);
  if (!current || current.inode !== staleHolder.inode || current.modifiedAtMs !== staleHolder.modifiedAtMs || current.content !== staleHolder.content) return;
  console.error(`[browser-automation] taking over a stale profile lock left by pid ${staleHolder.pid || "unknown"}`);
  await lock.fileSystem.rm(lock.path, { force: true });
}

function inUse(profileName) {
  return new PluginError(`Profile "${profileName}" is in use by another session or login window; wait for it to finish, or close it first.`, { kind: "browser_error" });
}

function checkProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (signalError) {
    return signalError.code === "EPERM";
  }
}
