/**
 * End to end through the graphrt CLI with a scripted model (a local HTTP endpoint and a committed recording; no key,
 * no real model call). Skipped when `graphrt` is not installed. Checks what the model was sent, what the run's events
 * record, and that the guard stops a leak before any model call.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startScriptedModel } from "./fixtures/scripted-model.mjs";
import { scriptedReply } from "./fixtures/scripted-reply.mjs";

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasGraphrt = spawnSync("graphrt", ["--version"], { stdio: "ignore" }).status === 0;
const skip = hasGraphrt ? false : "graphrt is not installed";

const RAW_VALUES = ["Budi Santoso", "budi@contoh.test", "0812-3456-7890", "3171015407900001", "4111 1111 1111 1111", "TKT-123456"];
const LEAKS = (text) => RAW_VALUES.filter((value) => text.includes(value));

async function workspace() {
  const dir = await mkdtemp(path.join(tmpdir(), "pii-mask-e2e-"));
  await symlink(pluginDir, path.join(dir, "pii-mask"), "junction");
  await cp(path.join(pluginDir, "pii.yaml"), path.join(dir, "pii.yaml"));
  return dir;
}

async function graphrt(args, options = {}) {
  const child = spawn("graphrt", args, { env: { ...process.env, PII_MASK_TEST_KEY: "fake-key" }, stdio: ["ignore", "pipe", "pipe"], ...options });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [status] = await once(child, "exit");
  return { status, stdout, stderr };
}

const events = (stdout) => stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("the shipped example restores the real values from a recorded model answer", { skip }, async () => {
  const dir = await workspace();
  const result = await graphrt(["run", path.join(pluginDir, "example.yaml"), "--plugins", dir, "--providers", path.join(pluginDir, "providers/providers.replay.yaml")]);
  assert.equal(result.status, 0, result.stderr.split("\n").filter((line) => !line.startsWith("warning")).join("\n"));
  assert.match(result.stdout, /Terima kasih Budi Santoso\. Kami hubungi budi@contoh\.test dan 0812-3456-7890 untuk TKT-123456\./);
});

test("the model is sent no personal value, and the run's records of the mask, guard and model steps hold none", { skip }, async () => {
  const dir = await workspace();
  const model = await startScriptedModel(scriptedReply);
  try {
    await writeFile(path.join(dir, "providers.yaml"), `providers:\n  - { name: openai, kind: openai, base_url: "${model.url}", api_key_env: PII_MASK_TEST_KEY }\n`);
    const result = await graphrt(["run", path.join(pluginDir, "example.yaml"), "--plugins", dir, "--providers", path.join(dir, "providers.yaml"), "-o", "events"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(LEAKS(JSON.stringify(model.requests)), []);
    assert.match(JSON.stringify(model.requests[0].messages), /\[PERSON_1\].*\[EMAIL_1\].*\[PHONE_1\].*\[NIK_1\].*\[CARD_1\].*\[TICKET_REF_1\]/);
    const recorded = events(result.stdout);
    for (const nodeId of ["mask", "check", "reply"]) {
      for (const event of recorded.filter((candidate) => candidate.node_id === nodeId)) assert.deepEqual(LEAKS(JSON.stringify(event)), [], `${nodeId}: ${event.type}`);
    }
    const final = recorded.find((event) => event.type === "run_succeeded");
    assert.match(JSON.stringify(final), /budi@contoh\.test/);
    assert.ok(!result.stderr.split("\n").some((line) => LEAKS(line).length > 0), "stderr holds a personal value");
  } finally {
    await model.close();
  }
});

test("without the mask step, the guard stops the run before any model call and names no value", { skip }, async () => {
  const dir = await workspace();
  const model = await startScriptedModel(scriptedReply);
  try {
    await writeFile(path.join(dir, "providers.yaml"), `providers:\n  - { name: openai, kind: openai, base_url: "${model.url}", api_key_env: PII_MASK_TEST_KEY }\n`);
    const leaky = (await readFile(path.join(pluginDir, "example.yaml"), "utf8")).replace('text: "{{#mask.data.masked#}}", config_file: pii.yaml }', 'text: "{{#start.complaint#}}", config_file: pii.yaml }');
    assert.notEqual(leaky, await readFile(path.join(pluginDir, "example.yaml"), "utf8"));
    await writeFile(path.join(dir, "leaky.yaml"), leaky);
    const result = await graphrt(["run", path.join(dir, "leaky.yaml"), "--plugins", dir, "--providers", path.join(dir, "providers.yaml"), "-o", "events"]);
    assert.notEqual(result.status, 0);
    assert.equal(model.requests.length, 0);
    const failure = events(result.stdout).find((event) => event.type === "node_failed" && event.node_id === "check");
    assert.ok(failure, "the guard step should fail");
    assert.match(JSON.stringify(failure), /pii_detected/);
    assert.match(JSON.stringify(failure), /EMAIL/);
    assert.deepEqual(LEAKS(JSON.stringify(failure)), []);
  } finally {
    await model.close();
  }
});

test("the offline example masks, guards and restores with no model", { skip }, async () => {
  const dir = await workspace();
  const result = await graphrt(["run", path.join(pluginDir, "example-offline.yaml"), "--plugins", dir, "--input", "complaint=Halo, saya Budi Santoso (budi@contoh.test, 0812-3456-7890), tiket TKT-123456. Mohon bantu."]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Masked: Halo, saya \[PERSON_1\] \(\[EMAIL_1\], \[PHONE_1\]\), tiket \[TICKET_REF_1\]\. Mohon bantu\./);
  assert.match(result.stdout, /Restored: Halo, saya Budi Santoso \(budi@contoh\.test, 0812-3456-7890\), tiket TKT-123456/);
});
