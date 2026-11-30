import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as realFileSystem from "node:fs/promises";
import { createTokenStore, resolveTokenDirectory } from "../lib/social-token-store.mjs";
import { createInstantSleep, NOW, withSocialFolder } from "./social-test-helpers.mjs";

const POSIX = process.platform !== "win32";

test("the token folder defaults to ~/.graphrt/social-publisher and takes an absolute or ~/ override", () => {
  assert.equal(resolveTokenDirectory({ HOME: "/home/owner" }), join("/home/owner", ".graphrt", "social-publisher"));
  assert.equal(resolveTokenDirectory({ HOME: "/home/owner", SOCIAL_PUBLISHER_TOKEN_DIR: "~/secrets/social" }), join("/home/owner", "secrets", "social"));
  assert.throws(() => resolveTokenDirectory({ SOCIAL_PUBLISHER_TOKEN_DIR: "relative/dir" }), { kind: "invalid_input" });
});

test("a record is written atomically with mode 0600 in a 0700 folder, and read back", async () => {
  await withSocialFolder(async ({ store, tokenDirectory }) => {
    assert.equal(await store.read("youtube"), null);
    const written = await store.write("youtube", { access_token: "a", refresh_token: "r" });
    assert.deepEqual([written.version, written.platform, written.updated_at], [1, "youtube", new Date(NOW).toISOString()]);
    assert.deepEqual(await store.read("youtube"), written);
    assert.deepEqual(await readdir(tokenDirectory), ["youtube.json"]); // no temp file left behind
    if (POSIX) {
      assert.equal((await stat(join(tokenDirectory, "youtube.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(tokenDirectory)).mode & 0o777, 0o700);
    }
    await assert.rejects(store.read("facebook"), { kind: "invalid_input" });
  });
});

test("a token file others can read, one that is not JSON, or one this plugin did not write is refused", { skip: POSIX ? false : "no POSIX modes on Windows" }, async () => {
  await withSocialFolder(async ({ store, tokenDirectory }) => {
    await store.write("tiktok", { access_token: "a" });
    const path = join(tokenDirectory, "tiktok.json");
    await chmod(path, 0o644);
    await assert.rejects(store.read("tiktok"), (error) => error.kind === "setup_required" && /chmod 600/.test(error.message));
    await writeFile(path, "{not json", { mode: 0o600 });
    await chmod(path, 0o600);
    await assert.rejects(store.read("tiktok"), /not valid JSON/);
    await writeFile(path, JSON.stringify({ version: 1, platform: "youtube" }));
    await assert.rejects(store.read("tiktok"), /not one this plugin wrote/);
  });
});

test("on Windows the mode check is skipped (the profile folder protects the file)", async () => {
  await withSocialFolder(async ({ tokenDirectory }) => {
    const store = createTokenStore({ directory: tokenDirectory, platform: "win32" });
    await store.write("instagram", { access_token: "a" });
    if (POSIX) await chmod(join(tokenDirectory, "instagram.json"), 0o644);
    assert.equal((await store.read("instagram")).access_token, "a");
  });
});

test("withLock runs one holder at a time and takes over a stale lock", async () => {
  await withSocialFolder(async ({ tokenDirectory }) => {
    // Real clock: a lock's age is measured against the lock file's mtime.
    const store = createTokenStore({ directory: tokenDirectory });
    const order = [];
    const slow = store.withLock("tiktok", async () => {
      order.push("first in");
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("first out");
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = store.withLock("tiktok", async () => order.push("second"));
    await Promise.all([slow, second]);
    assert.deepEqual(order, ["first in", "first out", "second"]);
    // A lock left by a crashed process (old mtime) is taken over.
    await writeFile(join(tokenDirectory, "tiktok.json.lock"), "999\n");
    const later = createTokenStore({ directory: tokenDirectory, now: () => Date.now() + 10 * 60000 });
    assert.equal(await later.withLock("tiktok", async () => "ran"), "ran");
    await assert.rejects(readFile(join(tokenDirectory, "tiktok.json.lock")), { code: "ENOENT" });
  });
});

test("a lock held too long ends in a retryable rate_limited error", async () => {
  await withSocialFolder(async ({ tokenDirectory }) => {
    let clock = Date.now();
    const store = createTokenStore({ directory: tokenDirectory, now: () => clock, sleep: async () => { clock += 5000; } });
    await realFileSystem.mkdir(tokenDirectory, { recursive: true });
    await writeFile(join(tokenDirectory, "youtube.json.lock"), "1\n");
    // The lock file's mtime is "now" in real time; the fake clock moves 5 s per wait but stays under the stale age.
    await assert.rejects(store.withLock("youtube", async () => "never"), (error) => error.kind === "rate_limited" && error.retryable === true);
  });
});

test("a rename refused for a moment (Windows reader) is tried again", async () => {
  await withSocialFolder(async ({ tokenDirectory }) => {
    let refusals = 2;
    const fileSystem = { ...realFileSystem, rename: async (from, to) => {
      if (refusals-- > 0) throw Object.assign(new Error("busy"), { code: "EPERM" });
      return realFileSystem.rename(from, to);
    } };
    const sleep = createInstantSleep();
    const store = createTokenStore({ directory: tokenDirectory, fileSystem, sleep });
    await store.write("youtube", { access_token: "a" });
    assert.equal(sleep.waits.length, 2);
    assert.equal((await store.read("youtube")).access_token, "a");
  });
});
