import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { parseAllowedDomains } from "../lib/allowlist.mjs";
import { acquireProfileLock } from "../lib/profile-lock.mjs";
import { assertProfileName, createProfileStore, MAX_PROFILE_BYTES, summarizeStorageState } from "../lib/profile-store.mjs";

/** Windows keeps no owner, group and other bits: a file there is private through the ACL of the profile folder it is in. */
const POSIX_MODES = process.platform !== "win32";
const key = randomBytes(32);
const allowedDomains = parseAllowedDomains("tugas.example.com, *.corp.example");
const storageState = {
  cookies: [
    { name: "sid", value: "cookie-SENTINEL-2", domain: "tugas.example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
    { name: "pref", value: "dark", domain: ".corp.example", path: "/", expires: 4102444800, httpOnly: false, secure: true, sameSite: "Lax" },
    { name: "old", value: "gone", domain: "tugas.example.com", path: "/", expires: 1000, httpOnly: false, secure: true, sameSite: "Lax" },
  ],
  origins: [{ origin: "https://tugas.example.com", localStorage: [{ name: "t", value: "storage-SENTINEL-3" }] }],
};
const content = { allowedDomains, loginUrl: { host: "tugas.example.com", path: "/masuk" }, storageState };

describe("profile store", () => {
  let directory;
  let store;
  beforeEach(async () => {
    directory = join(await mkdtemp(join(tmpdir(), "ba-store-")), "profiles");
    store = createProfileStore({ directory, now: () => new Date("2026-12-13T10:00:00.000Z") });
  });
  afterEach(() => rm(join(directory, ".."), { recursive: true, force: true }));

  test("names are 1 to 40 lower-case letters, digits and dashes", () => {
    for (const good of ["a", "dashboard-tugas", "x".repeat(40), "0-9"]) assert.equal(assertProfileName(good), good);
    for (const bad of ["", "x".repeat(41), "Dashboard", "a b", "a_b", "../x", "a/b", "a.b", "é", undefined, 5, null]) {
      assert.throws(() => assertProfileName(bad), (error) => error.kind === "invalid_input", String(bad));
    }
  });

  test("writes an encrypted file (mode 600) in a private directory (mode 700) and reads it back", async () => {
    assert.deepEqual(await store.write("dashboard-tugas", key, content), { savedAt: "2026-12-13T10:00:00.000Z" });
    if (POSIX_MODES) assert.equal((await stat(directory)).mode & 0o777, 0o700);
    const files = await readdir(directory);
    assert.deepEqual(files, ["dashboard-tugas.profile"], "no temporary file is left behind");
    if (POSIX_MODES) assert.equal((await stat(join(directory, files[0]))).mode & 0o777, 0o600);
    const onDisk = await readFile(join(directory, files[0]));
    for (const secret of ["cookie-SENTINEL-2", "storage-SENTINEL-3", "tugas.example.com", "fx", "sid"]) assert.equal(onDisk.includes(Buffer.from(secret)), false, secret);
    const read = await store.read("dashboard-tugas", key);
    assert.deepEqual(read.storageState, storageState);
    assert.deepEqual(read.allowedDomains, allowedDomains);
    assert.deepEqual(read.loginUrl, content.loginUrl);
    assert.equal(read.savedAt, "2026-12-13T10:00:00.000Z");
  });

  test("a missing profile reads as null; describe needs no key", async () => {
    assert.equal(await store.read("nope", key), null);
    assert.deepEqual(await store.describe("nope"), { exists: false, modifiedAt: null });
    await store.write("here", key, content);
    assert.equal((await store.describe("here")).exists, true);
  });

  test("a later write replaces the earlier state in one step", async () => {
    await store.write("p", key, content);
    await store.write("p", key, { ...content, storageState: { cookies: [], origins: [] } });
    assert.deepEqual((await store.read("p", key)).storageState, { cookies: [], origins: [] });
    assert.deepEqual(await readdir(directory), ["p.profile"]);
  });

  test("a wrong key, a blob copied to another profile and a damaged file are all refused without detail", async () => {
    await store.write("alpha", key, content);
    await copyFile(join(directory, "alpha.profile"), join(directory, "beta.profile"));
    await writeFile(join(directory, "broken.profile"), "garbage");
    for (const [name, usedKey] of [["alpha", randomBytes(32)], ["beta", key], ["broken", key]]) {
      await assert.rejects(store.read(name, usedKey), (error) => error.kind === "browser_error" && /Run `login` again/.test(error.message) && !error.message.includes("SENTINEL"), name);
    }
  });

  test("refuses to save a state over the size limit", async () => {
    const huge = { cookies: [{ name: "big", value: randomBytes(MAX_PROFILE_BYTES).toString("hex"), domain: "tugas.example.com", path: "/", expires: -1 }], origins: [] };
    await assert.rejects(store.write("big", key, { ...content, storageState: huge }), /larger than/);
    assert.equal((await store.describe("big")).exists, false);
  });

  test("remove deletes the file and says whether there was one", async () => {
    await store.write("gone", key, content);
    assert.equal(await store.remove("gone"), true);
    assert.equal(await store.remove("gone"), false);
  });

  test("a name that is not valid never reaches the file system", async () => {
    await assert.rejects(store.read("../escape", key), (error) => error.kind === "invalid_input");
    await assert.rejects(store.write("a/b", key, content), (error) => error.kind === "invalid_input");
    await assert.rejects(store.remove("..%2f"), (error) => error.kind === "invalid_input");
  });

  test("summaries carry counts and domain names, never values", () => {
    const summary = summarizeStorageState(storageState, Date.parse("2026-12-13T10:00:00Z"));
    assert.deepEqual(summary, { cookies: 3, domains: ["corp.example", "tugas.example.com"], unexpired_cookies: 2 });
    assert.equal(JSON.stringify(summary).includes("SENTINEL"), false);
    assert.deepEqual(summarizeStorageState({ cookies: [], origins: [] }), { cookies: 0, domains: [], unexpired_cookies: 0 });
  });

  test("the profile lock: a second holder is refused until release; a dead process's lock is taken over", async () => {
    const release = await store.lock("busy");
    await assert.rejects(store.lock("busy"), (error) => error.kind === "browser_error" && /in use/.test(error.message));
    await release();
    const again = await store.lock("busy");
    await again();
    // A lock file of a process that is gone.
    await writeFile(join(directory, "stale.lock"), "999999 old-token");
    const takenOver = await acquireProfileLock(directory, "stale", { isProcessAlive: () => false });
    await takenOver();
    // A lock held by another live process stays.
    await writeFile(join(directory, "alive.lock"), "424242 other-token");
    await assert.rejects(acquireProfileLock(directory, "alive", { isProcessAlive: (pid) => pid === 424242 }), /in use/);
  });

  test("a release of an old acquisition never removes the lock a newer one took", async () => {
    const first = await store.lock("race");
    await rm(join(directory, "race.lock"));
    const second = await store.lock("race");
    await first();
    await assert.rejects(store.lock("race"), /in use/);
    await second();
  });
});
