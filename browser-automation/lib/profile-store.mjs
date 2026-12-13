/**
 * Saved logins on disk: one encrypted file per profile in the state directory.
 *
 * The directory is created with mode 700 and each file with mode 600. A write goes to a temporary file in the same
 * directory and is renamed over the target, so a crash leaves either the old or the new state, never half of one.
 * The payload (`storage_state` = Playwright cookies and localStorage) exists in memory and inside the encrypted
 * blob only; nothing here logs it, and no operation exports it.
 */
import { randomBytes } from "node:crypto";
import * as nodeFileSystem from "node:fs/promises";
import { join } from "node:path";
import { readStoredAllowlist } from "./allowlist.mjs";
import { browserError, folderWriteFailure, invalidInput } from "./errors.mjs";
import { decryptProfile, encryptProfile, ProfileDecryptionError } from "./profile-crypto.mjs";
import { acquireProfileLock } from "./profile-lock.mjs";
import { PROFILE_NAME_PATTERN } from "./settings.mjs";

export const PROFILE_FILE_SUFFIX = ".profile";
export const MAX_PROFILE_BYTES = 8 * 1024 * 1024;
const PAYLOAD_VERSION = 1;

/**
 * Checks a profile name.
 *
 * @param name - From the operation arguments (unknown)
 * @returns The name (string)
 * @throws PluginError kind `invalid_input` - Not `[a-z0-9-]{1,40}`
 */
export function assertProfileName(name) {
  if (typeof name !== "string" || !PROFILE_NAME_PATTERN.test(name)) {
    throw invalidInput("`profile` must be a name of 1 to 40 characters: lower-case letters, digits and -");
  }
  return name;
}

/**
 * Creates the profile store for one state directory.
 *
 * @param options - `{directory, fileSystem, now}`; `fileSystem` and `now` are for tests (object)
 * @returns `{read, write, remove, describe, lock}` (object)
 */
export function createProfileStore({ directory, fileSystem = nodeFileSystem, now = () => new Date() }) {
  const fileFor = (name) => join(directory, `${assertProfileName(name)}${PROFILE_FILE_SUFFIX}`);
  const ensureDirectory = async () => {
    await fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
    await fileSystem.chmod(directory, 0o700);
  };
  return {
    /**
     * Reads and decrypts a profile.
     *
     * @param name - Profile name (string)
     * @param key - From parseSessionKey (Buffer)
     * @returns The payload, or null when the profile does not exist (Promise<object | null>)
     * @throws PluginError kind `browser_error` - The file cannot be decrypted or is malformed
     */
    async read(name, key) {
      const file = fileFor(name);
      let blob;
      try {
        blob = await fileSystem.readFile(file);
      } catch (readError) {
        if (readError.code === "ENOENT") return null;
        throw browserError("read saved login", readError.code ?? "the file cannot be read");
      }
      try {
        return normalizePayload(name, decryptProfile(key, name, blob));
      } catch (decryptError) {
        const reason = decryptError instanceof ProfileDecryptionError ? decryptError.message : "the saved login file is malformed";
        throw browserError("read saved login", `${reason}. Run \`login\` again to replace it, or \`logout\` to delete it.`);
      }
    },
    /**
     * Encrypts and saves a profile, replacing the previous state atomically.
     *
     * @param name - Profile name (string)
     * @param key - From parseSessionKey (Buffer)
     * @param content - `{allowedDomains, loginUrl, storageState}` (object)
     * @returns `{savedAt}` (Promise<object>)
     */
    async write(name, key, { allowedDomains, loginUrl, storageState }) {
      const target = fileFor(name);
      const savedAt = now().toISOString();
      const payload = {
        version: PAYLOAD_VERSION,
        profile: name,
        allowed_domains: { exact: allowedDomains.exact, wildcardSuffixes: allowedDomains.wildcardSuffixes },
        login_url: loginUrl ?? null,
        saved_at: savedAt,
        storage_state: { cookies: storageState.cookies ?? [], origins: storageState.origins ?? [] },
      };
      const blob = encryptProfile(key, name, payload);
      if (blob.length > MAX_PROFILE_BYTES) throw browserError("save login", `the state is larger than ${MAX_PROFILE_BYTES / 1024 / 1024} MB, so it was not saved`);
      try {
        await ensureDirectory();
      } catch (folderError) {
        throw folderWriteFailure("save a login", directory, folderError, "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR");
      }
      const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await fileSystem.writeFile(temporary, blob, { mode: 0o600, flag: "wx" });
        await fileSystem.rename(temporary, target);
      } catch (writeError) {
        await fileSystem.rm(temporary, { force: true }).catch(() => {});
        throw folderWriteFailure("save a login", directory, writeError, "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR");
      }
      return { savedAt };
    },
    /**
     * Deletes a profile's file.
     *
     * @param name - Profile name (string)
     * @returns true when a file was removed (Promise<boolean>)
     */
    async remove(name) {
      const file = fileFor(name);
      try {
        await fileSystem.unlink(file);
        return true;
      } catch (unlinkError) {
        if (unlinkError.code === "ENOENT") return false;
        throw browserError("delete saved login", unlinkError.code ?? "the file cannot be removed");
      }
    },
    /**
     * Tells whether a profile file exists, without needing the key.
     *
     * @param name - Profile name (string)
     * @returns `{exists, modifiedAt}` (Promise<object>)
     */
    async describe(name) {
      const file = fileFor(name);
      try {
        const stats = await fileSystem.stat(file);
        return { exists: true, modifiedAt: stats.mtime.toISOString() };
      } catch (statError) {
        if (statError.code === "ENOENT") return { exists: false, modifiedAt: null };
        throw browserError("read saved login", statError.code ?? "the file cannot be inspected");
      }
    },
    /** Takes the profile's lock (see profile-lock.mjs); the state directory is created first. */
    async lock(name) {
      assertProfileName(name);
      await ensureDirectory();
      return acquireProfileLock(directory, name, { fileSystem });
    },
  };
}

function normalizePayload(name, decoded) {
  const allowedDomains = readStoredAllowlist(decoded?.allowed_domains);
  const state = decoded?.storage_state;
  const isValid =
    decoded?.version === PAYLOAD_VERSION && decoded.profile === name && allowedDomains && Array.isArray(state?.cookies) && Array.isArray(state?.origins) && typeof decoded.saved_at === "string";
  if (!isValid) throw new Error("malformed");
  const loginUrl = decoded.login_url && typeof decoded.login_url.host === "string" && typeof decoded.login_url.path === "string" ? { host: decoded.login_url.host, path: decoded.login_url.path } : null;
  return { profile: name, allowedDomains, loginUrl, savedAt: decoded.saved_at, storageState: { cookies: state.cookies, origins: state.origins } };
}

/**
 * Summarises a storage state for results: counts and domain names only, never values.
 *
 * @param storageState - `{cookies, origins}` (object)
 * @param nowMs - Current time in ms, to tell expired cookies (number)
 * @returns `{cookies, domains, unexpired_cookies}` (object)
 */
export function summarizeStorageState(storageState, nowMs = Date.now()) {
  const cookies = storageState.cookies ?? [];
  const domains = new Set();
  let unexpired = 0;
  for (const cookie of cookies) {
    if (typeof cookie.domain === "string") domains.add(cookie.domain.replace(/^\./, "").toLowerCase());
    // `expires` is -1 for a session cookie, which lives as long as the browser context does.
    if (!(typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires * 1000 <= nowMs)) unexpired += 1;
  }
  return { cookies: cookies.length, domains: [...domains].sort().slice(0, 50), unexpired_cookies: unexpired };
}
