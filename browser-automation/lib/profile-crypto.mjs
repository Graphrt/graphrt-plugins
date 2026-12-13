/**
 * Encryption of a saved login (a profile) with AES-256-GCM.
 *
 * The key comes from BROWSER_AUTOMATION_SESSION_KEY (32 random bytes, base64) and is the only secret that has to live
 * in the owner's secret store; the blob itself can sit on disk. Each write uses a fresh random nonce, and the profile
 * name is bound in as associated data, so a blob copied to another profile's file fails to decrypt instead of being
 * accepted under another name. There is no plaintext fallback: without a valid key nothing is read or written.
 *
 * Blob layout: `BAP1` (4 bytes) | nonce (12) | GCM tag (16) | ciphertext (the profile payload as JSON).
 * No error message here ever contains the key, the plaintext or the blob.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { profileSetupRequired } from "./errors.mjs";

export const KEY_BYTES = 32;
const MAGIC = Buffer.from("BAP1");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ASSOCIATED_DATA_PREFIX = "browser-automation-profile:v1:";
const KEY_HELP = "Create one with `openssl rand -base64 32` and put it in the secret setting BROWSER_AUTOMATION_SESSION_KEY.";

/** Thrown for a blob that is not a profile of this name or was not written with this key. The cause is never detailed. */
export class ProfileDecryptionError extends Error {
  constructor() {
    super("the saved login cannot be read: it is damaged, belongs to another profile, or was saved with a different BROWSER_AUTOMATION_SESSION_KEY");
    this.name = "ProfileDecryptionError";
  }
}

/**
 * Turns the key setting into the 32-byte key.
 *
 * @param rawKey - The setting's text: 32 bytes as base64 (string | null | undefined)
 * @returns The key (Buffer)
 * @throws PluginError kind `setup_required` - The key is missing, not base64, or not 32 bytes (the value is never echoed)
 *
 * @example
 * parseSessionKey(randomBytes(32).toString("base64")); // Buffer of 32 bytes
 */
export function parseSessionKey(rawKey) {
  const text = String(rawKey ?? "").trim();
  if (!text) throw profileSetupRequired(`Saved logins need an encryption key: BROWSER_AUTOMATION_SESSION_KEY is not set. ${KEY_HELP}`);
  // Node's base64 decoder skips junk characters, so check the alphabet first.
  const decoded = /^[A-Za-z0-9+/_-]+={0,2}$/.test(text) ? Buffer.from(text, "base64") : Buffer.alloc(0);
  if (decoded.length !== KEY_BYTES) throw profileSetupRequired(`BROWSER_AUTOMATION_SESSION_KEY must be exactly ${KEY_BYTES} random bytes written as base64. ${KEY_HELP}`);
  return decoded;
}

/**
 * Encrypts a profile payload.
 *
 * @param key - From parseSessionKey (Buffer)
 * @param profileName - The profile the blob belongs to (string)
 * @param payload - JSON-serialisable profile content (object)
 * @returns The blob to write to disk (Buffer)
 */
export function encryptProfile(key, profileName, payload) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData(profileName));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
}

/**
 * Decrypts a blob written by encryptProfile for the same profile name and key.
 *
 * @param key - From parseSessionKey (Buffer)
 * @param profileName - The profile the file is read for (string)
 * @param blob - The file's bytes (Buffer)
 * @returns The payload (object)
 * @throws ProfileDecryptionError - Wrong key, another profile's blob, a truncated or altered file
 */
export function decryptProfile(key, profileName, blob) {
  const headerLength = MAGIC.length + NONCE_BYTES + TAG_BYTES;
  if (!Buffer.isBuffer(blob) || blob.length <= headerLength || !blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new ProfileDecryptionError();
  try {
    const nonce = blob.subarray(MAGIC.length, MAGIC.length + NONCE_BYTES);
    const tag = blob.subarray(MAGIC.length + NONCE_BYTES, headerLength);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(associatedData(profileName));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(blob.subarray(headerLength)), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new ProfileDecryptionError();
  }
}

function associatedData(profileName) {
  return Buffer.from(`${ASSOCIATED_DATA_PREFIX}${profileName}`, "utf8");
}
