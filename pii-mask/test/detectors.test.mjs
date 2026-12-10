import { test } from "node:test";
import assert from "node:assert/strict";
import { createDetector, luhnValid, nikShaped, normalizePhone } from "../lib/detectors.mjs";
import { parseSettings } from "../lib/config.mjs";

// Invented values only. The card is the well-known test number, the NIK is laid out like one but belongs to nobody.
const NIK = "3171234567890001";
const CARD = "4111 1111 1111 1111";

const detect = (text, settings = {}) => createDetector(parseSettings(settings)).scan(text).map((finding) => [finding.type, text.slice(finding.start, finding.end)]);

test("checksum and layout helpers", () => {
  assert.equal(luhnValid("4111111111111111"), true);
  assert.equal(luhnValid("4111111111111112"), false);
  assert.equal(nikShaped(NIK), false); // month 78 does not exist
  assert.equal(nikShaped("3171015407900001"), true); // woman born on the 14th (54), month 07
  assert.equal(nikShaped("0071015407900001"), false);
});

test("emails, also next to punctuation", () => {
  assert.deepEqual(detect("Kirim ke budi.s+promo@contoh.test, atau (siti@mail.contoh.co.id)."), [["EMAIL", "budi.s+promo@contoh.test"], ["EMAIL", "siti@mail.contoh.co.id"]]);
  assert.deepEqual(detect("tidak ada @ di sini, a@b"), []);
});

test("Indonesian phone numbers written several ways", () => {
  for (const written of ["0812-3456-7890", "+62 812 3456 7890", "62812345678901", "081234567890", "(021) 555 1234", "+6221 5551234", "0812 3456 7890"]) {
    assert.deepEqual(detect(`Telp ${written} ya`), [["PHONE", written]], written);
  }
});

test("international phone numbers need a + or 00; plain numbers and dates are left alone", () => {
  assert.deepEqual(detect("Call +65 9123 4567 now"), [["PHONE", "+65 9123 4567"]]);
  assert.deepEqual(detect("Call +1 (415) 555-0132."), [["PHONE", "+1 (415) 555-0132"]]);
  assert.deepEqual(detect("tanggal 2026-12-08, total 1.250.000 dan 12345678"), []);
});

test("two phone numbers written one after the other are two findings", () => {
  assert.deepEqual(detect("081234567890 081234567891"), [["PHONE", "081234567890"], ["PHONE", "081234567891"]]);
});

test("NIK, NPWP, cards and accounts", () => {
  assert.deepEqual(detect("NIK 3171015407900001."), [["NIK", "3171015407900001"]]);
  assert.deepEqual(detect("NPWP 01.234.567.8-901.000 dan 012345678901000"), [["NPWP", "01.234.567.8-901.000"], ["NPWP", "012345678901000"]]);
  assert.deepEqual(detect(`Kartu ${CARD} exp 12/30`), [["CARD", CARD]]);
  assert.deepEqual(detect("No. rekening: 1234567890 a.n. Budi"), [["ACCOUNT", "1234567890"], ["PERSON", "Budi"]]);
  assert.deepEqual(detect("Account No 987-654-3210"), [["ACCOUNT", "987-654-3210"]]);
  assert.deepEqual(detect("nomor 1234567890 saja"), []);
});

test("a 16-digit number laid out like a NIK is a NIK, one that is not and passes the checksum is a card", () => {
  assert.deepEqual(detect("4111111111111111"), [["CARD", "4111111111111111"]]);
  assert.deepEqual(detect("3171015407900001"), [["NIK", "3171015407900001"]]);
});

test("an order number that passes the checksum is not a card; the networks' test numbers are", () => {
  // Invented order numbers of 18 and 16 digits starting with 1, each passing the Luhn check.
  assert.deepEqual(detect("order 100000000000000008 shipped"), []);
  assert.deepEqual(detect("order 1000000000000008 shipped"), []);
  for (const card of ["2223000048400011", "378282246310005", "3530111333300000", "6011111111111117"]) {
    assert.deepEqual(detect(`card ${card}`), [["CARD", card]], card);
  }
});

test("detect narrows the built-in detectors; allow keeps exact values", () => {
  const text = "a@contoh.test 081234567890";
  assert.deepEqual(detect(text, { detect: ["email"] }), [["EMAIL", "a@contoh.test"]]);
  assert.deepEqual(detect(text, { allow: ["A@CONTOH.TEST"] }), [["PHONE", "081234567890"]]);
});

test("terms and patterns are yours, win over built-ins, and respect word edges", () => {
  const settings = { terms: { PERSON: ["Budi Santoso"] }, patterns: [{ name: "employee id", regex: "EMP-\\d{6}" }] };
  assert.deepEqual(detect("budi santoso (EMP-123456) tidak Budi Santosoputra", { ...settings, detect: ["email"] }), [["PERSON", "budi santoso"], ["EMPLOYEE_ID", "EMP-123456"]]);
  assert.deepEqual(detect("EMP-1234567890123456", { patterns: [{ name: "emp", regex: "EMP-\\d+" }] }), [["EMP", "EMP-1234567890123456"]]);
});

test("settings that could hang or do nothing are refused", () => {
  for (const regex of ["(a+)+$", "(\\w*)*x", "(a)\\1", "(?=a)a", "a*", ""]) {
    assert.throws(() => createDetector(parseSettings({ patterns: [{ name: "x", regex }] })), { kind: "invalid_input" }, regex);
  }
  assert.throws(() => parseSettings({ patterns: [{ name: "x", regex: "a", flags: "g" }] }), { kind: "invalid_input" });
  assert.throws(() => parseSettings({ detect: ["passport"] }), { kind: "invalid_input", message: /passport/ });
  assert.throws(() => parseSettings({ colour: 1 }), { kind: "invalid_input", message: /colour/ });
  assert.throws(() => parseSettings({ terms: { "": ["x"] } }), { kind: "invalid_input" });
});

test("a long run of digits and spaces is scanned fast", () => {
  const started = Date.now();
  createDetector(parseSettings({})).scan(`${"1 ".repeat(20000)}x`);
  assert.ok(Date.now() - started < 2000);
});

test("every way of writing one phone number has one normalised form", () => {
  const same = ["0812-3456-7890", "+62 812 3456 7890", "6281234567890", "081234567890", "+62 (0)812 3456 7890", "0062 812-3456-7890", "62-812-3456-7890"];
  assert.deepEqual([...new Set(same.map(normalizePhone))], ["+6281234567890"]);
  assert.notEqual(normalizePhone("08123456789"), normalizePhone("081234567890")); // one digit shorter: another number
  assert.equal(normalizePhone("(021) 555 1234"), normalizePhone("+62 21 5551234"));
  assert.equal(normalizePhone("+65 9123 4567"), "+6591234567");
  assert.equal(normalizePhone("0065 9123 4567"), "+6591234567");
  assert.notEqual(normalizePhone("+65 9123 4567"), normalizePhone("+62 9123 4567"));
});
