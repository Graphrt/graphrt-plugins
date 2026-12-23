import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createS3Store } from "../lib/marketplace-publish.mjs";
import { installProductionDependencies } from "../lib/plugin-package.mjs";

/** The fake `npm` is a shell script, which Windows does not start; plugins are packed on Linux runners only. */
const NEEDS_A_SHELL_SCRIPT = process.platform === "win32" ? "the fake npm is a shell script, and plugins are packed on Linux runners only" : false;

/** A plugin directory with one dependency and a lockfile, and a directory with an `npm` that is the given shell script. */
function withFakeNpm(script, action) {
  const root = mkdtempSync(join(tmpdir(), "install-timeout-"));
  try {
    const staged = join(root, "plugin");
    const bin = join(root, "bin");
    mkdirSync(staged);
    mkdirSync(bin);
    writeFileSync(join(staged, "package.json"), JSON.stringify({ name: "acme", version: "1.0.0", dependencies: { zod: "3.0.0" } }));
    writeFileSync(join(staged, "package-lock.json"), "{}");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "npm"), 0o755);
    return action(staged, { PATH: `${bin}:/usr/bin:/bin` });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an npm ci that never answers is stopped after the timeout, with a message that says so", { skip: NEEDS_A_SHELL_SCRIPT }, () => {
  withFakeNpm("sleep 30", (staged, environment) => {
    const started = Date.now();
    assert.throws(() => installProductionDependencies(staged, environment, null, 400), /npm ci did not finish in 0\.4 seconds and was stopped/);
    assert.ok(Date.now() - started < 10_000, "it did not wait for the sleep");
  });
});

test("without a timeout (a release) npm runs as before, and a failing npm is still an error", { skip: NEEDS_A_SHELL_SCRIPT }, () => {
  withFakeNpm("exit 0", (staged, environment) => {
    installProductionDependencies(staged, environment, null, undefined);
  });
  withFakeNpm("exit 3", (staged, environment) => {
    assert.throws(() => installProductionDependencies(staged, environment, null, 5000), /npm ci failed \(exit 3\)/);
  });
});

test("the AWS CLI calls of the queue's store carry the timeout, and the store of a release has none", () => {
  const seen = [];
  const run = (command, args, options) => {
    seen.push(options);
    return { status: 0, stdout: "[]", stderr: "" };
  };
  createS3Store("bucket", { run, timeoutMs: 1234 }).list("a/");
  createS3Store("bucket", { run }).list("a/");
  assert.equal(seen[0].timeout, 1234);
  assert.equal(seen[0].killSignal, "SIGKILL");
  assert.equal(seen[1].timeout, undefined);
  const timedOut = () => ({ error: Object.assign(new Error("spawnSync aws ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null });
  assert.throws(() => createS3Store("bucket", { run: timedOut, timeoutMs: 5 }).list("a/"), /ETIMEDOUT/);
});
