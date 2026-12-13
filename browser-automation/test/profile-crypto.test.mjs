import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { decryptProfile, encryptProfile, parseSessionKey, ProfileDecryptionError } from "../lib/profile-crypto.mjs";

const key = randomBytes(32);
const payload = { profile: "dashboard-tugas", storage_state: { cookies: [{ name: "fx_sid", value: "cookie-SENTINEL-1" }], origins: [] } };

describe("parseSessionKey", () => {
  test("accepts 32 bytes as base64 and nothing else, never echoing the value", () => {
    assert.equal(parseSessionKey(key.toString("base64")).length, 32);
    assert.equal(parseSessionKey(`  ${key.toString("base64")}\n`).length, 32, "surrounding whitespace is fine");
    const secretLooking = "not-base64-SENTINEL-KEY!";
    for (const bad of [undefined, null, "", "   ", secretLooking, randomBytes(16).toString("base64"), randomBytes(33).toString("base64"), "AAAA AAAA"]) {
      assert.throws(
        () => parseSessionKey(bad),
        (error) => error.kind === "setup_required" && !error.message.includes("SENTINEL") && /openssl rand -base64 32/.test(error.message),
        String(bad),
      );
    }
  });
});

describe("profile encryption", () => {
  test("round-trips, and the blob holds no plaintext", () => {
    const blob = encryptProfile(key, "dashboard-tugas", payload);
    assert.deepEqual(decryptProfile(key, "dashboard-tugas", blob), payload);
    assert.equal(blob.includes(Buffer.from("cookie-SENTINEL-1")), false);
    assert.equal(blob.includes(Buffer.from("fx_sid")), false);
    assert.equal(blob.includes(Buffer.from("cookies")), false);
  });

  test("a fresh nonce per write: the same payload never gives the same blob", () => {
    assert.notDeepEqual(encryptProfile(key, "a", payload), encryptProfile(key, "a", payload));
  });

  test("a wrong key, another profile's name, a flipped byte and a truncated file all fail the same way", () => {
    const blob = encryptProfile(key, "dashboard-tugas", payload);
    const flipped = Buffer.from(blob);
    flipped[flipped.length - 1] ^= 1;
    const flippedHeader = Buffer.from(blob);
    flippedHeader[6] ^= 1;
    const cases = {
      "wrong key": () => decryptProfile(randomBytes(32), "dashboard-tugas", blob),
      "moved to another profile": () => decryptProfile(key, "other-profile", blob),
      "flipped ciphertext": () => decryptProfile(key, "dashboard-tugas", flipped),
      "flipped nonce": () => decryptProfile(key, "dashboard-tugas", flippedHeader),
      truncated: () => decryptProfile(key, "dashboard-tugas", blob.subarray(0, 20)),
      empty: () => decryptProfile(key, "dashboard-tugas", Buffer.alloc(0)),
      "not a blob": () => decryptProfile(key, "dashboard-tugas", Buffer.from("plain text, not encrypted at all")),
    };
    for (const [name, attempt] of Object.entries(cases)) {
      assert.throws(attempt, (error) => error instanceof ProfileDecryptionError && !error.message.includes("SENTINEL"), name);
    }
  });
});
