import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deleteOldScreenshots, writeScreenshotFile } from "../lib/screenshots.mjs";

test("a screenshot gets a generated name (host only) in a 700 folder as a 600 file; old generated ones are deleted, other files never", async () => {
  const root = await mkdtemp(join(tmpdir(), "ba-shots-"));
  try {
    const directory = join(root, "shots");
    const first = await writeScreenshotFile(directory, Buffer.from("png"), "https://tasks.example.com/board?token=SECRET#x");
    assert.match(first, /\/\d{4}-\d{2}-\d{2}T[\d-]+Z-tasks\.example\.com-[0-9a-f]{8}\.png$/);
    assert.equal(first.includes("SECRET"), false);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(first)).mode & 0o777, 0o600);
    const unrelated = join(directory, "notes.png");
    await writeFile(unrelated, "keep me");
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    await utimes(first, old, old);
    await utimes(unrelated, old, old);
    const second = await writeScreenshotFile(directory, Buffer.from("png2"), "https://tasks.example.com/");
    assert.deepEqual((await readdir(directory)).sort(), ["notes.png", second.split("/").pop()].sort());
    assert.equal(await deleteOldScreenshots(join(root, "missing"), Date.now()), 0, "a missing folder is not an error");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
