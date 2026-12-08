/**
 * The token map of a run, kept only in this process's memory. It is never written to disk, never returned by a node
 * and never put in an error, so it cannot reach a log, a run record or a model. A vault is named by an unguessable
 * handle that a node passes on to the next one; it expires after a time without use and holds a bounded number of values.
 */
import { randomBytes } from "node:crypto";
import { invalidInput, vaultUnavailable } from "./errors.mjs";

const MAX_VAULTS = 200;
const MAX_ENTRIES_PER_VAULT = 100_000;
export const DEFAULT_TTL_MINUTES = 60;
export const MIN_HANDLE_LENGTH = 16;
const HANDLE_PATTERN = /^[A-Za-z0-9_.:-]{16,80}$/;

export class Vault {
  #tokenByKey = new Map();
  #valueByToken = new Map();
  #counters = new Map();
  #expiresAt;
  #ttlMs;

  constructor(ttlMinutes, now) {
    this.#ttlMs = ttlMinutes * 60_000;
    this.#expiresAt = now + this.#ttlMs;
  }

  touch(now) {
    this.#expiresAt = now + this.#ttlMs;
  }

  expired(now) {
    return now >= this.#expiresAt;
  }

  get size() {
    return this.#valueByToken.size;
  }

  /**
   * The token of a value: the same value of the same type always gets the same token in this vault.
   *
   * @param type - Token type such as EMAIL (string)
   * @param value - The original text (string)
   * @param sameAs - What counts as "the same value" when it is not the exact text, e.g. a normalised phone number;
   *   the first original text seen for it is the one `unmask` restores (string, defaults to `value`)
   * @returns Token such as `[EMAIL_1]` (string)
   */
  tokenFor(type, value, sameAs = value) {
    const key = `${type}\u0000${sameAs}`;
    const known = this.#tokenByKey.get(key);
    if (known) return known;
    if (this.#valueByToken.size >= MAX_ENTRIES_PER_VAULT) throw invalidInput(`More than ${MAX_ENTRIES_PER_VAULT} different personal values in one run; split the input`);
    const number = (this.#counters.get(type) ?? 0) + 1;
    this.#counters.set(type, number);
    const token = `[${type}_${number}]`;
    this.#tokenByKey.set(key, token);
    this.#valueByToken.set(token, value);
    return token;
  }

  /**
   * @param token - Token such as `[EMAIL_1]` (string)
   * @returns The original text, or undefined when this vault never made that token
   */
  valueOf(token) {
    return this.#valueByToken.get(token);
  }

  /** Overwrites what is kept, so the values do not wait for the garbage collector. */
  wipe() {
    this.#tokenByKey.clear();
    this.#valueByToken.clear();
    this.#counters.clear();
  }
}

export class VaultStore {
  #vaults = new Map();
  #clock;

  constructor(clock = Date.now) {
    this.#clock = clock;
  }

  #sweep() {
    const now = this.#clock();
    for (const [handle, vault] of this.#vaults) {
      if (vault.expired(now)) {
        vault.wipe();
        this.#vaults.delete(handle);
      }
    }
  }

  /**
   * Opens the vault of a handle, or a new one.
   *
   * @param handle - Handle given by the workflow (at least 16 characters, e.g. the run id), or undefined for a random one
   * @param ttlMinutes - Minutes without use after which the vault is forgotten (number)
   * @returns `{handle, vault}` (object)
   */
  open(handle, ttlMinutes = DEFAULT_TTL_MINUTES) {
    this.#sweep();
    if (handle !== undefined && !HANDLE_PATTERN.test(handle)) throw invalidInput(`\`vault\` must be ${MIN_HANDLE_LENGTH} to 80 letters, digits or . _ : - (use {{#sys.run_id#}}), so another run cannot guess it`);
    const name = handle ?? randomBytes(16).toString("hex");
    const existing = this.#vaults.get(name);
    if (existing) {
      existing.touch(this.#clock());
      return { handle: name, vault: existing };
    }
    if (this.#vaults.size >= MAX_VAULTS) throw vaultUnavailable(`Too many runs hold personal data in this plugin at once (${MAX_VAULTS}); wait for one to finish or use \`forget\` on the restore step`);
    const vault = new Vault(ttlMinutes, this.#clock());
    this.#vaults.set(name, vault);
    return { handle: name, vault };
  }

  /**
   * @param handle - Handle from the mask step (string)
   * @returns The vault (Vault)
   * @throws PluginError kind `vault_unavailable` - When it never existed, expired, was forgotten, or the plugin restarted
   */
  require(handle) {
    this.#sweep();
    const vault = typeof handle === "string" ? this.#vaults.get(handle) : undefined;
    if (!vault) throw vaultUnavailable("No token map for this `vault`: it expired, was forgotten, or the plugin restarted since the mask step. Run the mask step again in the same run, and keep both steps in one workflow run");
    vault.touch(this.#clock());
    return vault;
  }

  /**
   * @param handle - Handle of the vault to delete (string)
   * @returns Whether a vault was deleted (boolean)
   */
  forget(handle) {
    const vault = this.#vaults.get(handle);
    if (!vault) return false;
    vault.wipe();
    return this.#vaults.delete(handle);
  }

  get count() {
    this.#sweep();
    return this.#vaults.size;
  }
}
