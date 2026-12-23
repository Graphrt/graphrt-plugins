import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { deleteOldScreenshots, writeScreenshotFile } from "../lib/screenshots.mjs";

/** Windows keeps no owner, group and other bits: a file there is private through the ACL of the profile folder it is in. */
const POSIX_MODES = process.platform !== "win32";

test("a screenshot gets a generated name (host only) in a 700 folder as a 600 file; old generated ones are deleted, other files never", async () => {
  const root = await mkdtemp(join(tmpdir(), "ba-shots-"));
  try {
    const directory = join(root, "shots");
    const first = await writeScreenshotFile(directory, Buffer.from("png"), "https://tasks.example.com/board?token=SECRET#x");
    assert.match(first, /[\\/]\d{4}-\d{2}-\d{2}T[\d-]+Z-tasks\.example\.com-[0-9a-f]{8}\.png$/);
    assert.equal(first.includes("SECRET"), false);
    if (POSIX_MODES) {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(first)).mode & 0o777, 0o600);
    }
    const unrelated = join(directory, "notes.png");
    await writeFile(unrelated, "keep me");
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    await utimes(first, old, old);
    await utimes(unrelated, old, old);
    const second = await writeScreenshotFile(directory, Buffer.from("png2"), "https://tasks.example.com/");
    assert.deepEqual((await readdir(directory)).sort(), ["notes.png", basename(second)].sort());
    assert.equal(await deleteOldScreenshots(join(root, "missing"), Date.now()), 0, "a missing folder is not an error");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder that cannot be used is a browser_error that names the folder and the sandbox grant, and quotes no file name", async () => {
  const root = await mkdtemp(join(tmpdir(), "ba-shots-"));
  try {
    const blocker = join(root, "a-file");
    await writeFile(blocker, "x");
    const error = await writeScreenshotFile(join(blocker, "inside"), Buffer.from("png"), "https://app.example/board").then(
      () => null,
      (failure) => failure,
    );
    assert.equal(error.kind, "browser_error");
    assert.match(error.message, /^Could not save a screenshot in .*a-file[\\/]inside: /);
    assert.equal(/\.png/.test(error.message), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("folderWriteFailure: the reason is in words, and only a permission error points at the sandbox grant", async () => {
  const { folderWriteFailure } = await import("../lib/errors.mjs");
  const grant = "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR";
  const table = [
    ["EACCES", /permission denied.*set(ting)? GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR/s],
    ["EPERM", /permission denied/],
    ["EROFS", /read-only/],
    ["ENOSPC", /disk is full/],
    ["EWEIRD", /file system refused/],
  ];
  for (const [code, expected] of table) {
    const error = folderWriteFailure("save a login", "/srv/state", Object.assign(new Error(`${code}: open '/srv/state/secret-name.profile'`), { code }), grant);
    assert.equal(error.kind, "browser_error");
    assert.match(error.message, expected, code);
    assert.equal(error.message.includes("secret-name"), false, "the system's message, which names files, is not passed on");
    if (!["EACCES", "EPERM"].includes(code)) assert.equal(error.message.includes(grant), false, code);
  }
});
