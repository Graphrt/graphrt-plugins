import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildRecording, linkRowTextToInputs, previewOf, publicStepUrl, variableNameFor } from "../lib/recorder-steps.mjs";

const choice = (primary, extra = {}) => ({ primary, fallbacks: [], kind: "role", brittle: false, scoped: false, ...extra });
const BUTTON = choice({ role: "button", name: "Simpan", exact: true });
const SEARCH = choice({ label: "Cari tugas", exact: true });
const open = (url = "https://tugas.example.com/board?token=abc#x", reason = "start") => ({ kind: "open", url, reason });
const click = (target = BUTTON, at = 1000) => ({ kind: "click", choice: target, at });
const type = (value, extra = {}) => ({ kind: "type", choice: SEARCH, field: "doc:f1", label: "Cari tugas", value, sensitive: false, submit: false, at: 2000, ...extra });
const ops = (recording) => recording.nodes.filter((node) => node.n !== undefined).map((node) => node.op);

describe("steps from events", () => {
  test("open comes first, with the query string and fragment dropped and a warning saying so", () => {
    const recording = buildRecording([open()]);
    assert.equal(recording.nodes[0].url, "https://tugas.example.com/board");
    assert.match(recording.warnings[0], /query string/);
    assert.deepEqual(publicStepUrl("https://a.example/p?q=1"), { url: "https://a.example/p", dropped: true });
  });

  test("typing is one step per field with the final value; a second pass over the same field replaces the first", () => {
    const recording = buildRecording([open(), type("Lap"), type("Laporan Q4")]);
    assert.deepEqual(ops(recording), ["open", "type"]);
    assert.deepEqual(recording.variables, [{ variable: "cari_tugas", label: "Cari tugas", sensitive: false, default: "Laporan Q4" }]);
    assert.equal(recording.nodes[1].text, "{{#start.cari_tugas#}}");
  });

  test("a field typed and then emptied leaves no step, only a warning", () => {
    const recording = buildRecording([open(), type("abc"), type("")]);
    assert.deepEqual(ops(recording), ["open"]);
    assert.deepEqual(recording.variables, []);
    assert.ok(recording.warnings.some((warning) => /cleared/.test(warning)));
  });

  test("type followed by Enter on the same field is one type step with submit; Enter elsewhere is a press", () => {
    const merged = buildRecording([open(), type("x"), { kind: "press", key: "Enter", choice: SEARCH, field: "doc:f1", at: 2100 }]);
    assert.deepEqual(ops(merged), ["open", "type"]);
    assert.equal(merged.nodes[1].submit, true);
    const separate = buildRecording([open(), click(), { kind: "press", key: "Escape", choice: null, at: 3000 }]);
    assert.deepEqual(ops(separate), ["open", "click", "press"]);
    assert.equal(separate.nodes[2].target, undefined, "a key pressed on the page has no target");
  });

  test("an identical click right after another is one click; the same click much later is kept", () => {
    assert.deepEqual(ops(buildRecording([open(), click(BUTTON, 1000), click(BUTTON, 1300)])), ["open", "click"]);
    assert.deepEqual(ops(buildRecording([open(), click(BUTTON, 1000), click(BUTTON, 5000)])), ["open", "click", "click"]);
  });

  test("the last choice in a list or box wins when it is made twice in a row", () => {
    const select = (option) => ({ kind: "select", choice: choice({ label: "Status", exact: true }), field: "doc:s", option, at: 1 });
    const recording = buildRecording([open(), select("Terbuka"), select("Selesai")]);
    assert.deepEqual(ops(recording), ["open", "select"]);
    assert.equal(recording.nodes[1].option, "Selesai");
  });

  test("a navigation a click caused adds a wait for the next step's target, once", () => {
    const recording = buildRecording([open(), click(), { kind: "navigated" }, click(choice({ role: "button", name: "Konfirmasi", exact: true }), 9000)]);
    assert.deepEqual(ops(recording), ["open", "click", "wait_for", "click"]);
    assert.deepEqual(recording.nodes[2].target, { role: "button", name: "Konfirmasi", exact: true });
    assert.equal(recording.nodes[2].state, "visible");
    assert.deepEqual(ops(buildRecording([open(), click(), { kind: "navigated" }])), ["open", "click"], "nothing follows, so nothing to wait for");
  });

  test("a page opened by hand closes the session and opens a new one that the later steps use", () => {
    const recording = buildRecording([open(), click(), open("https://tugas.example.com/laporan", "typed"), click(BUTTON, 9000)]);
    assert.deepEqual(ops(recording), ["open", "click", "close", "open", "click"]);
    assert.equal(recording.nodes[2].id, "close_1");
    assert.equal(recording.nodes[3].id, "open_2");
    assert.equal(recording.nodes[4].session, "{{#open_2.data.session#}}");
    assert.equal(recording.nodes[1].session, "{{#open.data.session#}}");
  });

  test("a login form is a comment and one warning, never a step", () => {
    const recording = buildRecording([open("https://x.example/masuk"), { kind: "login_form" }, { kind: "login_form" }, click()], { profile: "dashboard-tugas" });
    assert.equal(recording.nodes.filter((node) => node.comment).length, 1);
    assert.equal(recording.warnings.filter((warning) => /login form/.test(warning)).length, 1);
    assert.equal(recording.nodes[0].profile, "dashboard-tugas");
  });

  test("a brittle target is flagged and warned about once the row text is linked", () => {
    const recording = linkRowTextToInputs(buildRecording([open(), click(choice({ css: "main > button" }, { brittle: true, kind: "structural" }))]));
    assert.ok(recording.warnings.some((warning) => /structural CSS path/.test(warning)));
  });
});

describe("typed values become inputs", () => {
  test("a non-sensitive value is the input's default; names come from the label and stay unique", () => {
    const recording = buildRecording([open(), type("a", { field: "doc:1" }), click(), type("b", { field: "doc:2", at: 5000 })]);
    assert.deepEqual(recording.variables.map((variable) => variable.variable), ["cari_tugas", "cari_tugas_2"]);
    assert.deepEqual(recording.variables.map((variable) => variable.default), ["a", "b"]);
  });

  test("a sensitive field has no default and no value anywhere in the result", () => {
    const sentinel = "SENTINEL-OTP-8841";
    const recording = buildRecording([open(), type(null, { sensitive: true, label: "Kode verifikasi", choice: choice({ label: "Kode verifikasi", exact: true }) })]);
    assert.deepEqual(recording.variables, [{ variable: "kode_verifikasi", label: "Kode verifikasi", sensitive: true }]);
    assert.equal(recording.nodes[1].sensitive, true);
    assert.equal(JSON.stringify(recording).includes(sentinel), false);
    assert.match(recording.nodes[1].description, /sensitive: value not recorded/);
  });

  test("a step the person marked sensitive drops its value, default and preview", () => {
    const sentinel = "SENTINEL-MARKED-5521";
    const recording = buildRecording([open(), type(sentinel)], { sensitiveSteps: new Set([2]) });
    assert.equal(JSON.stringify(recording).includes(sentinel), false);
    assert.equal(recording.nodes[1].sensitive, true);
    assert.equal(recording.variables[0].sensitive, true);
    assert.equal(recording.variables[0].default, undefined);
  });

  test("typed text with template syntax is not kept as a default", () => {
    const recording = buildRecording([open(), type("{{#start.password#}}")]);
    assert.equal(recording.variables[0].sensitive, true);
    assert.equal(JSON.stringify(recording).includes("start.password"), false, "except the input's own reference");
  });

  test("row text that equals a typed value follows the input", () => {
    const row = choice({ role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "Laporan Q4" } }, { scoped: true });
    const recording = linkRowTextToInputs(buildRecording([open(), type("Laporan Q4"), click(row)]));
    assert.equal(recording.nodes[2].target.within.has_text, "{{#start.cari_tugas#}}");
  });

  test("row text that looks like data that changes is warned about", () => {
    const row = choice({ role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "TASK-1042" } }, { scoped: true });
    const recording = linkRowTextToInputs(buildRecording([open(), click(row)]));
    assert.ok(recording.warnings.some((warning) => /TASK-1042/.test(warning)));
  });

  test("variable names are lower-case ascii with underscores", () => {
    assert.equal(variableNameFor("Kode verifikasi"), "kode_verifikasi");
    assert.equal(variableNameFor("  Nomor Kartu (16 digit)! "), "nomor_kartu_16_digit");
    assert.equal(variableNameFor("日本語"), "isian");
    assert.equal(variableNameFor("1st"), "isian_1st");
  });

  test("the preview shows the first three characters only", () => {
    assert.equal(previewOf("ab"), '"ab"');
    assert.equal(previewOf("Laporan Q4"), '"Lap…"');
  });
});
