import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { VaultStore } from "../lib/vault.mjs";

// All people and numbers here are invented.
const COMPLAINT = "Halo, saya Budi Santoso (budi@contoh.test, 0812-3456-7890). NIK 3171015407900001, NPWP 01.234.567.8-901.000. Kartu 4111 1111 1111 1111, rekening: 1234567890. Ulangi: budi@contoh.test.";
const RAW_VALUES = ["Budi Santoso", "budi@contoh.test", "0812-3456-7890", "3171015407900001", "01.234.567.8-901.000", "4111 1111 1111 1111", "1234567890"];

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, options = {}) => (await run(name, args, { source: "node", ...options })).data;
const settings = { terms: { PERSON: ["Budi Santoso"] } };

const assertNoRawValue = (value, label) => {
  const text = JSON.stringify(value);
  for (const raw of RAW_VALUES) assert.ok(!text.includes(raw), `${label} leaks ${raw.slice(0, 3)}...`);
};

test("manifest: local only, no tools, three nodes, one optional env", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.equal(manifest.permissions.secrets, false);
  assert.deepEqual(manifest.permissions.env, ["PII_MASK_CONFIG_DIRS"]);
  assert.deepEqual(manifest.nodes.map((node) => node.kind), ["pii-mask.mask", "pii-mask.unmask", "pii-mask.guard"]);
  assert.deepEqual(manifest.tools, []);
  assert.equal(manifest.min_graphrt_version, "0.8.0");
});

test("an agent can call none of them", async () => {
  for (const name of ["mask", "unmask", "guard"]) await assert.rejects(run(name, { text: "x", vault: "x".repeat(20) }, { source: "tool" }), { kind: "invalid_input", message: /Unknown operation/ });
});

test("mask then unmask gives back the original text, and the model-facing text holds none of the values", async () => {
  const masked = await call("mask", { text: COMPLAINT, ...settings });
  assertNoRawValue(masked, "mask output");
  assert.match(masked.masked, /\[PERSON_1\].*\[EMAIL_1\].*\[PHONE_1\].*\[NIK_1\].*\[NPWP_1\].*\[CARD_1\].*\[ACCOUNT_1\]/);
  assert.deepEqual(masked.counts, { PERSON: 1, EMAIL: 2, PHONE: 1, NIK: 1, NPWP: 1, CARD: 1, ACCOUNT: 1 });
  assert.equal(masked.total, 8);
  assert.equal(masked.distinct_values, 7);
  const restored = await call("unmask", { text: `Jawaban untuk ${masked.masked}`, vault: masked.vault });
  assert.equal(restored.restored, `Jawaban untuk ${COMPLAINT}`);
  assert.equal(restored.restored_count, 8);
  assert.deepEqual(restored.unknown_tokens, []);
});

test("the same value gets the same token across steps of one vault, and different values differ", async () => {
  const vault = "run-0123456789abcdef";
  const first = await call("mask", { text: "a@contoh.test dan b@contoh.test", vault });
  const second = await call("mask", { text: "kirim ke b@contoh.test lalu a@contoh.test lalu c@contoh.test", vault });
  assert.equal(first.masked, "[EMAIL_1] dan [EMAIL_2]");
  assert.equal(second.masked, "kirim ke [EMAIL_2] lalu [EMAIL_1] lalu [EMAIL_3]");
  assert.equal(second.vault, vault);
  const other = await call("mask", { text: "b@contoh.test", vault: "run-other-0123456789" });
  assert.equal(other.masked, "[EMAIL_1]");
});

test("without a vault each mask step gets its own random, unguessable handle", async () => {
  const one = await call("mask", { text: "a@contoh.test" });
  const two = await call("mask", { text: "a@contoh.test" });
  assert.match(one.vault, /^[0-9a-f]{32}$/);
  assert.notEqual(one.vault, two.vault);
  await assert.rejects(call("mask", { text: "x", vault: "short" }), { kind: "invalid_input", message: /16 to 80/ });
});

test("structured data keeps its shape; flagged fields are masked whole, numbers too", async () => {
  const rows = { customers: [{ customer_name: "Siti Aminah", note: "hubungi 081234567890", amount: 150000, pin: 123456 }, { customer_name: "Siti Aminah", note: "-", amount: 2, pin: 654321 }] };
  const masked = await call("mask", { structured: rows, fields: { customer_name: "PERSON", PIN: "SECRET_PIN" } });
  assert.deepEqual(masked.masked, { customers: [{ customer_name: "[PERSON_1]", note: "hubungi [PHONE_1]", amount: 150000, pin: "[SECRET_PIN_1]" }, { customer_name: "[PERSON_1]", note: "-", amount: 2, pin: "[SECRET_PIN_2]" }] });
  const restored = await call("unmask", { structured: JSON.stringify(masked.masked), vault: masked.vault });
  assert.deepEqual(restored.restored, { customers: [{ customer_name: "Siti Aminah", note: "hubungi 081234567890", amount: 150000, pin: "123456" }, { customer_name: "Siti Aminah", note: "-", amount: 2, pin: "654321" }] });
});

test("exactly one of text and structured; bad structured input is explained", async () => {
  await assert.rejects(call("mask", {}), { kind: "invalid_input", message: /exactly one/ });
  await assert.rejects(call("mask", { text: "a", structured: {} }), { kind: "invalid_input", message: /exactly one/ });
  await assert.rejects(call("mask", { structured: "plain words" }), { kind: "invalid_input", message: /structured/ });
});

test("unmask: unknown tokens stay and are listed; strict fails; a model's case change is tolerated; forget deletes the map", async () => {
  const { vault } = await call("mask", { text: "a@contoh.test" });
  const answer = await call("unmask", { text: "[email_1] [ EMAIL_1 ] [EMAIL_9] [PHONE_1]", vault });
  assert.equal(answer.restored, "a@contoh.test a@contoh.test [EMAIL_9] [PHONE_1]");
  assert.deepEqual(answer.unknown_tokens, ["[EMAIL_9]", "[PHONE_1]"]);
  await assert.rejects(call("unmask", { text: "[EMAIL_9]", vault, strict: true }), { kind: "vault_unavailable", message: /never made/ });
  const forgotten = await call("unmask", { text: "[EMAIL_1]", vault, forget: true });
  assert.equal(forgotten.vault_forgotten, true);
  await assert.rejects(call("unmask", { text: "[EMAIL_1]", vault }), { kind: "vault_unavailable", message: /No token map/ });
});

test("unmask without a vault fails clearly and never guesses", async () => {
  await assert.rejects(call("unmask", { text: "[EMAIL_1]" }), { kind: "invalid_input", message: /vault/ });
  await assert.rejects(call("unmask", { text: "[EMAIL_1]", vault: "nonexistent-handle-123" }), { kind: "vault_unavailable" });
});

test("the vault forgets after its time without use", () => {
  let now = 1_000_000;
  const store = new VaultStore(() => now);
  const { handle, vault } = store.open(undefined, 5);
  vault.tokenFor("EMAIL", "a@contoh.test");
  now += 4 * 60_000;
  assert.equal(store.require(handle).valueOf("[EMAIL_1]"), "a@contoh.test"); // use renews it
  now += 4 * 60_000;
  assert.equal(store.require(handle).valueOf("[EMAIL_1]"), "a@contoh.test");
  now += 6 * 60_000;
  assert.throws(() => store.require(handle), { kind: "vault_unavailable" });
  assert.equal(store.count, 0);
});

test("a token already in the input is reported, because unmask could not tell it apart", async () => {
  const masked = await call("mask", { text: "kode [EMAIL_1] dan a@contoh.test" });
  assert.equal(masked.token_lookalikes_in_input, 1);
});

test("guard fails with types, counts and places, never the values", async () => {
  await assert.rejects(call("guard", { text: COMPLAINT, ...settings }), (error) => {
    assert.equal(error.kind, "pii_detected");
    assert.equal(error.retryable, false);
    assert.match(error.message, /2 EMAIL.*1 PHONE.*1 NIK/);
    assert.match(error.message, /line 1/);
    assert.match(error.message, /pii-mask\.mask/);
    assertNoRawValue(error.message, "guard error");
    return true;
  });
  await assert.rejects(call("guard", { structured: { rows: [{ contact: "a@contoh.test" }, { contact: "ok" }], owner: "Siti" }, fields: ["owner"] }), (error) => {
    assert.match(error.message, /rows\[0\]\.contact; owner/);
    assert.ok(!error.message.includes("a@contoh.test") && !error.message.includes("Siti"));
    return true;
  });
});

test("guard passes masked text, reports instead of failing in report mode, and honours allow", async () => {
  const masked = await call("mask", { text: COMPLAINT, ...settings });
  assert.deepEqual(await call("guard", { text: masked.masked, ...settings }), { clean: true, total: 0, counts: {}, findings: [] });
  const report = await call("guard", { text: COMPLAINT, mode: "report" });
  assert.equal(report.clean, false);
  assert.equal(report.counts.EMAIL, 2);
  assertNoRawValue(report, "guard report");
  assert.equal((await call("guard", { text: "tulis ke halo@acme.test", allow: ["halo@acme.test"] })).clean, true);
});

test("a person's own YAML file is read from the workflow folder; the node's keys win; other places are refused", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "pii-mask-"));
  const workflowDir = path.join(root, "workflow");
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(workflowDir);
  await mkdir(elsewhere);
  await writeFile(path.join(workflowDir, "pii.yaml"), "terms:\n  PERSON: [Budi Santoso]\npatterns:\n  - { name: EMPLOYEE_ID, regex: 'EMP-\\d{6}' }\ndetect: [email]\n");
  await writeFile(path.join(elsewhere, "secret.yaml"), "detect: [email]\n");
  const linked = await symlink(path.join(elsewhere, "secret.yaml"), path.join(workflowDir, "link.yaml")).then(() => true, () => false); // links need a privilege on Windows
  const text = "Budi Santoso EMP-123456 a@contoh.test 081234567890";
  const masked = await call("mask", { text, config_file: "pii.yaml" }, { workflowDir });
  assert.equal(masked.masked, "[PERSON_1] [EMPLOYEE_ID_1] [EMAIL_1] 081234567890");
  assert.equal((await call("mask", { text, config_file: "pii.yaml", detect: ["email", "phone"] }, { workflowDir })).masked, "[PERSON_1] [EMPLOYEE_ID_1] [EMAIL_1] [PHONE_1]");
  await assert.rejects(call("mask", { text, config_file: "../elsewhere/secret.yaml" }, { workflowDir }), { kind: "invalid_input", message: /inside the workflow's folder/ });
  if (linked) await assert.rejects(call("mask", { text, config_file: "link.yaml" }, { workflowDir }), { kind: "invalid_input", message: /inside/ });
  await assert.rejects(call("mask", { text, config_file: "missing.yaml" }, { workflowDir }), { kind: "invalid_input", message: /not found/ });
  await assert.rejects(call("mask", { text, config_file: "pii.txt" }, { workflowDir }), { kind: "invalid_input", message: /\.yaml/ });
  const allowed = createOperationRunner(pluginDefinition, { PII_MASK_CONFIG_DIRS: elsewhere });
  assert.equal((await allowed("mask", { text: "a@contoh.test", config_file: path.join(elsewhere, "secret.yaml") }, { source: "node", workflowDir })).data.masked, "[EMAIL_1]");
});

test("a bad YAML file is explained without echoing its content", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pii-mask-"));
  await writeFile(path.join(dir, "bad.yaml"), "terms: [unclosed\n");
  await assert.rejects(call("mask", { text: "x", config_file: "bad.yaml" }, { workflowDir: dir }), { kind: "invalid_input", message: /not valid YAML/ });
  await writeFile(path.join(dir, "typo.yaml"), "pattern: []\n");
  await assert.rejects(call("mask", { text: "x", config_file: "typo.yaml" }, { workflowDir: dir }), { kind: "invalid_input", message: /Unknown setting: pattern/ });
});

test("nothing is written to stdout or stderr while masking", async () => {
  const written = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    const masked = await call("mask", { text: COMPLAINT, ...settings });
    await call("unmask", { text: masked.masked, vault: masked.vault });
    await call("guard", { text: COMPLAINT, mode: "report" });
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  assert.deepEqual(written.filter((line) => RAW_VALUES.some((raw) => line.includes(raw))), []);
});

test("one phone number written four ways gets one token; unmask restores the form written first", async () => {
  const text = "Hubungi 0812-3456-7890, atau +62 812 3456 7890, atau 6281234567890. Nomor lain: 0812-3456-7891.";
  const masked = await call("mask", { text, vault: "run-phone-0123456789", detect: ["phone"] });
  assert.equal(masked.masked, "Hubungi [PHONE_1], atau [PHONE_1], atau [PHONE_1]. Nomor lain: [PHONE_2].");
  assert.equal(masked.distinct_values, 2);
  assert.equal(masked.total, 4);
  const restored = await call("unmask", { text: "Telepon [PHONE_1] dan [PHONE_2].", vault: masked.vault });
  assert.equal(restored.restored, "Telepon 0812-3456-7890 dan 0812-3456-7891.");
});

test("the first form seen in a vault stays the restored one, across mask steps and in records", async () => {
  const vault = "run-phone-first-0123456";
  await call("mask", { structured: { telp: "+62 812 3456 7890" }, vault, detect: ["phone"] });
  const second = await call("mask", { structured: [{ kontak: "081234567890" }, { kontak: "0812 3456 7890" }], vault, detect: ["phone"] });
  assert.deepEqual(second.masked, [{ kontak: "[PHONE_1]" }, { kontak: "[PHONE_1]" }]);
  const restored = await call("unmask", { text: "[PHONE_1]", vault });
  assert.equal(restored.restored, "+62 812 3456 7890");
});

test("a person and an address in free text are masked, restored and counted; a person is not an address", async () => {
  const text = "Pesanan a.n. Dewi Lestari dikirim ke Jl. Melati No. 5, RT 03/RW 04, Kel. Sukamaju, Kota Bandung 40123. Bapak Andi Wijaya menunggu.";
  const masked = await call("mask", { text });
  assert.equal(masked.masked, "Pesanan a.n. [PERSON_1] dikirim ke [ADDRESS_1]. [PERSON_2] menunggu.".replace("[PERSON_2]", "Bapak [PERSON_2]"));
  assert.deepEqual(masked.counts, { PERSON: 2, ADDRESS: 1 });
  for (const raw of ["Dewi Lestari", "Melati", "Sukamaju", "40123", "Andi Wijaya"]) assert.ok(!JSON.stringify(masked).includes(raw), raw);
  const restored = await call("unmask", { text: masked.masked, vault: masked.vault });
  assert.equal(restored.restored, text);
});

test("person and address are switched off per type with `detect`, and the guard follows the same setting", async () => {
  const text = "Kirim ke Jl. Melati No. 5 untuk Bapak Andi Wijaya";
  assert.equal((await call("mask", { text, detect: ["email", "phone"] })).masked, text);
  assert.equal((await call("mask", { text, detect: ["address"] })).masked, "Kirim ke [ADDRESS_1] untuk Bapak Andi Wijaya");
  assert.equal((await call("mask", { text, detect: ["person"] })).masked, "Kirim ke Jl. Melati No. 5 untuk Bapak [PERSON_1]");
  assert.equal((await call("guard", { text, detect: ["email"], mode: "report" })).clean, true);
  await assert.rejects(call("guard", { text }), { kind: "pii_detected", message: /ADDRESS.*PERSON|PERSON.*ADDRESS/ });
  await assert.rejects(call("guard", { text, detect: ["person"] }), { kind: "pii_detected", message: /1 PERSON/ });
});

test("a guard message about a person or an address names the place, never the text", async () => {
  await assert.rejects(call("guard", { structured: { catatan: "Bapak Andi Wijaya, Jl. Melati No. 5" } }), (error) => {
    assert.equal(error.kind, "pii_detected");
    assert.match(error.message, /catatan/);
    assert.ok(!/Andi|Wijaya|Melati/.test(error.message));
    return true;
  });
});
