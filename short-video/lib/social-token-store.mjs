/**
 * Local storage for the OAuth tokens of the direct social publishers: one JSON file per platform
 * (`youtube.json`, `tiktok.json`, `instagram.json`) in a private folder, by default `~/.graphrt/social-publisher`.
 *
 * - The folder is created with mode 0700 and each file is written with mode 0600 (a temp file, then a rename, so
 *   a crash never leaves half a file). On Linux and macOS a token file that others can read is refused until it
 *   is `chmod 600` again; Windows has no such modes and relies on the user profile folder's permissions.
 * - A refresh that rotates the refresh token (TikTok does) must not race another process: `withLock` holds a
 *   lock file while it reads, refreshes and writes. A lock older than two minutes is taken over.
 * - The files hold tokens, never client secrets (those stay in the owner's own files and variables), and their
 *   contents are never logged or returned by an operation.
 */
import { randomBytes } from "node:crypto";
import * as defaultFileSystem from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome, readText } from "./environment-readers.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { sleepUnlessCancelled } from "./shared/sleep.mjs";

export const TOKEN_DIRECTORY_VARIABLE = "SOCIAL_PUBLISHER_TOKEN_DIR";
export const TOKEN_RECORD_VERSION = 1;
const STORED_PLATFORMS = new Set(["youtube", "tiktok", "instagram"]);
const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const LOCK_STALE_MS = 120000;
const LOCK_WAIT_MS = 30000;
const LOCK_POLL_MS = 200;
const RENAME_ATTEMPTS = 5;
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * The token folder: SOCIAL_PUBLISHER_TOKEN_DIR, else `~/.graphrt/social-publisher`.
 *
 * @param environment - Environment variables (object)
 * @returns Absolute path (string)
 * @throws PluginError kind `invalid_input` - When the variable is not an absolute path
 */
export function resolveTokenDirectory(environment = {}) {
  const homeDirectory = environment.HOME || environment.USERPROFILE || homedir();
  const configured = readText(environment, TOKEN_DIRECTORY_VARIABLE);
  return configured ? expandHome(configured, homeDirectory, TOKEN_DIRECTORY_VARIABLE) : join(homeDirectory, ".graphrt", "social-publisher");
}

/**
 * Creates the token store over one folder.
 *
 * @param options - `{directory, fileSystem, platform, sleep, now}`; platform is `process.platform` (object)
 * @returns `{directory, read, write, remove, withLock}` (object)
 */
export function createTokenStore({ directory, fileSystem = defaultFileSystem, platform = process.platform, sleep = defaultSleep, now = Date.now }) {
  const context = { directory, fileSystem, checksModes: platform !== "win32", sleep, now };
  return {
    directory,
    read: (name) => readRecord(context, name),
    write: (name, record) => writeRecord(context, name, record),
    remove: (name) => removeRecord(context, name),
    withLock: (name, work, signal) => withLock(context, name, work, signal),
  };
}

function filePath(context, name) {
  if (!STORED_PLATFORMS.has(name)) throw new PluginError(`Unknown platform ${JSON.stringify(name)}`, { kind: "invalid_input" });
  return join(context.directory, `${name}.json`);
}

/**
 * Reads one platform's record.
 *
 * @returns The record, or null when the platform was never connected (Promise<object|null>)
 * @throws PluginError kind `setup_required` - When the file is unreadable, too large, not JSON, or readable by others
 */
async function readRecord(context, name) {
  const path = filePath(context, name);
  let stats;
  try {
    stats = await context.fileSystem.stat(path);
  } catch (statError) {
    if (statError.code === "ENOENT") return null;
    throw new PluginError(`The ${name} token file cannot be read (${statError.code ?? "error"})`, { kind: "setup_required" });
  }
  if (!stats.isFile()) throw new PluginError(`The ${name} token file is not a regular file`, { kind: "setup_required" });
  if (stats.size > MAX_TOKEN_FILE_BYTES) throw new PluginError(`The ${name} token file is larger than ${MAX_TOKEN_FILE_BYTES} bytes`, { kind: "setup_required" });
  if (context.checksModes && (stats.mode & 0o077) !== 0) {
    throw new PluginError(`The ${name} token file can be read by other users; run chmod 600 on it (in ${context.directory}) or connect again`, { kind: "setup_required" });
  }
  let text;
  try {
    text = await context.fileSystem.readFile(path, "utf8");
  } catch (readError) {
    throw new PluginError(`The ${name} token file cannot be read (${readError.code ?? "error"})`, { kind: "setup_required" });
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new PluginError(`The ${name} token file is not valid JSON; connect ${name} again`, { kind: "setup_required" });
  }
  if (!record || typeof record !== "object" || record.version !== TOKEN_RECORD_VERSION || record.platform !== name) {
    throw new PluginError(`The ${name} token file is not one this plugin wrote; connect ${name} again`, { kind: "setup_required" });
  }
  return record;
}

/**
 * Writes one platform's record atomically, mode 0600, in a folder of mode 0700.
 *
 * @param record - Token record; `version`, `platform` and `updated_at` are set here (object)
 * @returns The record as written (Promise<object>)
 */
async function writeRecord(context, name, record) {
  const path = filePath(context, name);
  await context.fileSystem.mkdir(context.directory, { recursive: true, mode: 0o700 });
  if (context.checksModes) await context.fileSystem.chmod(context.directory, 0o700);
  const written = { ...record, version: TOKEN_RECORD_VERSION, platform: name, updated_at: new Date(context.now()).toISOString() };
  const temporaryPath = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await context.fileSystem.open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(written, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await renameWithRetries(context, temporaryPath, path);
  } catch (renameError) {
    await context.fileSystem.rm(temporaryPath, { force: true });
    throw new PluginError(`The ${name} token file could not be saved (${renameError.code ?? "error"})`, { kind: "plugin_error" });
  }
  return written;
}

// On Windows a rename onto a file another process is reading fails for a moment (EPERM/EACCES/EBUSY).
async function renameWithRetries(context, from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await context.fileSystem.rename(from, to);
      return;
    } catch (renameError) {
      if (attempt >= RENAME_ATTEMPTS || !BUSY_CODES.has(renameError.code)) throw renameError;
      await context.sleep(50 * attempt);
    }
  }
}

async function removeRecord(context, name) {
  await context.fileSystem.rm(filePath(context, name), { force: true });
}

/**
 * Runs `work` while holding the platform's lock file.
 *
 * @param work - `async () => result` (function)
 * @param signal - Cancels the wait (AbortSignal, optional)
 * @returns work's result (Promise)
 * @throws PluginError kind `rate_limited` (retryable) - When another process holds the lock for longer than 30 s
 */
async function withLock(context, name, work, signal) {
  const lockPath = `${filePath(context, name)}.lock`;
  await context.fileSystem.mkdir(context.directory, { recursive: true, mode: 0o700 });
  const startedAt = context.now();
  let handle;
  for (;;) {
    try {
      handle = await context.fileSystem.open(lockPath, "wx", 0o600);
      break;
    } catch (lockError) {
      if (lockError.code !== "EEXIST") throw new PluginError(`The ${name} token lock cannot be taken (${lockError.code ?? "error"})`, { kind: "plugin_error" });
    }
    if (await isStale(context, lockPath)) {
      await context.fileSystem.rm(lockPath, { force: true });
      continue;
    }
    if (context.now() - startedAt > LOCK_WAIT_MS) {
      throw new PluginError(`Another process is refreshing the ${name} token; try again in a minute`, { kind: "rate_limited", retryable: true });
    }
    await context.sleep(LOCK_POLL_MS, signal);
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
    await handle.close();
    return await work();
  } finally {
    await context.fileSystem.rm(lockPath, { force: true });
  }
}

async function isStale(context, lockPath) {
  try {
    const stats = await context.fileSystem.stat(lockPath);
    return context.now() - stats.mtimeMs > LOCK_STALE_MS;
  } catch (statError) {
    return statError.code === "ENOENT";
  }
}

function defaultSleep(milliseconds, signal) {
  return sleepUnlessCancelled(milliseconds, signal, "Waiting for the token lock was cancelled");
}
