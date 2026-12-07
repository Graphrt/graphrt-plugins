import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";

const run = createOperationRunner(pluginDefinition, {});
const call = async (name, args, source = "tool") => (await run(name, args, { source })).data;
const words = async (amount, include_currency = true) => (await call("terbilang", { amount, include_currency })).text;

test("manifest: offline, no secrets, five read-only tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.permissions.network, false);
  assert.equal(manifest.permissions.secrets, false);
  assert.deepEqual(manifest.tools.map((tool) => tool.name), ["terbilang", "format_amount", "normalize_phone", "check_npwp", "read_nik"]);
  assert.ok(manifest.tools.every((tool) => tool.effects.join() === "read"));
});

test("terbilang: the cases that trip people up", async () => {
  assert.equal(await words("0"), "nol rupiah");
  assert.equal(await words("11"), "sebelas rupiah");
  assert.equal(await words("100"), "seratus rupiah");
  assert.equal(await words("1000"), "seribu rupiah");
  assert.equal(await words("2000"), "dua ribu rupiah");
  assert.equal(await words("111000"), "seratus sebelas ribu rupiah");
  assert.equal(await words("1250000"), "satu juta dua ratus lima puluh ribu rupiah");
  assert.equal(await words("1000001"), "satu juta satu rupiah");
  assert.equal(await words("123456789"), "seratus dua puluh tiga juta empat ratus lima puluh enam ribu tujuh ratus delapan puluh sembilan rupiah");
  assert.equal(await words("2500000000000"), "dua triliun lima ratus miliar rupiah");
  assert.equal(await words("1500.50"), "seribu lima ratus koma lima rupiah");
  assert.equal(await words("12.05"), "dua belas koma nol lima rupiah");
  assert.equal(await words("-5000", false), "minus lima ribu");
  assert.equal(await words(1250000, false), "satu juta dua ratus lima puluh ribu");
});

test("terbilang refuses what it cannot write", async () => {
  await assert.rejects(call("terbilang", { amount: "12abc" }), { kind: "invalid_input" });
  await assert.rejects(call("terbilang", { amount: "1.234" }), { kind: "invalid_input" });
  await assert.rejects(call("terbilang", { amount: "1e-7" }), { kind: "invalid_input", message: /exponents/ });
  await assert.rejects(call("terbilang", { amount: "1E3" }), { kind: "invalid_input" });
  await assert.rejects(call("terbilang", { amount: "1000000000000000" }), { message: /too large/ });
});

test("format_amount: Indonesian and English separators, bad currency explained", async () => {
  assert.equal((await call("format_amount", { amount: 1250000 })).formatted, "Rp 1.250.000");
  assert.equal((await call("format_amount", { amount: 1250000, locale: "en-US" })).formatted, "IDR 1,250,000");
  assert.equal((await call("format_amount", { amount: 19.5, currency: "usd", locale: "en-US", decimals: 2 })).formatted, "$19.50");
  await assert.rejects(call("format_amount", { amount: 1, currency: "RUPIAH" }), { kind: "invalid_input", message: /3-letter/ });
});

test("phone numbers: common writings give one +62 form; wrong lengths and junk are flagged", async () => {
  const { results, valid_count: validCount } = await call("normalize_phone", { phone_list: ["0812-3456-7890", "+62 812 3456 7890", "628123456789012", "(021) 555 1234", "08123", "abc", "+65 9123 4567", "0062 812 3456"] });
  assert.equal(results[0].e164, "+628123456789".concat("0"));
  assert.equal(results[1].e164, "+6281234567890");
  assert.equal(results[2].valid, false);
  assert.equal(results[3].type, "landline");
  assert.equal(results[3].e164, "+62215551234");
  assert.equal(results[4].valid, false);
  assert.match(results[4].reason, /9 to 12 digits/);
  assert.equal(results[5].e164, null);
  assert.equal(results[6].type, "foreign");
  assert.equal(results[6].valid, null);
  assert.equal(validCount, 3);
  assert.equal((await call("normalize_phone", { phone: "081234567890" }, "node")).count, 1);
});

test("phone: needs at least one value and at most 1000", async () => {
  await assert.rejects(call("normalize_phone", {}), { kind: "invalid_input", message: /at least one/ });
  await assert.rejects(call("normalize_phone", { phone_list: Array.from({ length: 1001 }, () => "081234567890") }), { kind: "invalid_input" });
});

test("NPWP: 15 digits in the standard layout, 16 digits, and wrong lengths", async () => {
  const { results } = await call("check_npwp", { npwp_list: ["01.234.567.8-901.000", "012345678901000", "1234567890123456", "12345"] });
  assert.equal(results[0].valid, true);
  assert.equal(results[0].formatted, "01.234.567.8-901.000");
  assert.equal(results[0].as_16_digits, "0012345678901000");
  assert.equal(results[1].formatted, "01.234.567.8-901.000");
  assert.equal(results[2].format, "npwp_16");
  assert.equal(results[3].valid, false);
  assert.match(results[3].reason, /15 or 16 digits/);
});

test("NIK: reads area, birth date and gender; women have 40 added to the day; impossible dates fail", async () => {
  const { results } = await call("read_nik", { nik_list: ["3171012503900001", "3171016503900002", "3171013102900001", "317101250390", "0001012503900001"] });
  assert.equal(results[0].valid, true);
  assert.equal(results[0].birth_date, "1990-03-25");
  assert.equal(results[0].gender, "male");
  assert.equal(results[0].province_code, "31");
  assert.equal(results[0].regency_code, "3171");
  assert.equal(results[1].gender, "female");
  assert.equal(results[1].birth_date, "1990-03-25");
  assert.equal(results[2].valid, false);
  assert.match(results[2].reason, /birth date/);
  assert.equal(results[3].valid, false);
  assert.match(results[3].reason, /16 digits/);
  assert.equal(results[4].valid, false);
});

test("format_amount refuses a locale it does not know instead of silently using another", async () => {
  await assert.rejects(call("format_amount", { amount: 1, locale: "zz" }), { kind: "invalid_input", message: /not available/ });
});

test("identity checks: future birth date, letters, all zeros, empty phone, and every result says which input it is about", async () => {
  const tomorrow = new Date(Date.now() + 2 * 86_400_000);
  const futureNik = `320101${String(tomorrow.getUTCDate()).padStart(2, "0")}${String(tomorrow.getUTCMonth() + 1).padStart(2, "0")}${String(tomorrow.getUTCFullYear() % 100).padStart(2, "0")}0001`;
  const nik = (await call("read_nik", { nik_list: ["3201013112990001", "32010101010100O1", futureNik] })).results;
  assert.equal(nik[0].valid, true);
  assert.equal(nik[1].valid, false);
  assert.match(nik[1].reason, /letter/);
  assert.equal(nik[1].input, "32010101010100O1");
  assert.equal(nik[2].valid, false);
  assert.match(nik[2].reason, /future/);
  assert.match((await call("check_npwp", { npwp: "000000000000000" })).results[0].reason, /zeros/);
  assert.match((await call("normalize_phone", { phone_list: ["", "0812345678"] })).results[0].reason, /empty/);
});
