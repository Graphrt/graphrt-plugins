import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { buildRecording, linkRowTextToInputs } from "../lib/recorder-steps.mjs";
import { emitWorkflow, slugifyName, yamlString } from "../lib/recorder-yaml.mjs";

const goldenPath = fileURLToPath(new URL("./golden/dashboard.yaml", import.meta.url));
const choice = (primary, extra = {}) => ({ primary, fallbacks: [], kind: "role", brittle: false, scoped: false, ...extra });
const DONE_IN_ROW = choice({ role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "Laporan Q4" } }, { scoped: true, fallbacks: [{ css: '[data-testid="task-done"]' }] });

function dashboardEvents() {
  return [
    { kind: "open", url: "https://tugas.example.com/board", reason: "start" },
    { kind: "type", choice: choice({ label: "Cari tugas", exact: true }), field: "d:search", label: "Cari tugas", value: "Laporan Q4", sensitive: false, submit: false, at: 1000 },
    { kind: "press", key: "Enter", choice: choice({ label: "Cari tugas", exact: true }), field: "d:search", at: 1100 },
    { kind: "click", choice: DONE_IN_ROW, at: 2000 },
    { kind: "navigated" },
    { kind: "select", choice: choice({ label: "Status", exact: true }), field: "d:status", option: "Selesai", at: 3000 },
    { kind: "select", choice: choice({ label: "Kirim notifikasi", exact: true }), field: "d:notify", checked: true, at: 3500 },
    { kind: "type", choice: choice({ label: "Kode verifikasi", exact: true }), field: "d:otp", label: "Kode verifikasi", value: null, sensitive: true, submit: false, at: 4000 },
    { kind: "click", choice: choice({ css: "main > div:nth-of-type(2) > button" }, { brittle: true, kind: "structural" }), at: 6000 },
  ];
}

function emit(events, profile = null) {
  const recording = linkRowTextToInputs(buildRecording(events, { profile }));
  return emitWorkflow(recording, { name: "tandai-tugas-selesai", profile, recordedOn: "2026-12-13", hosts: ["tugas.example.com"] });
}

describe("workflow YAML", () => {
  test("matches the golden file, which is the shape of spec section 5.5", async () => {
    const text = emit(dashboardEvents(), "dashboard-tugas");
    if (process.env.UPDATE_GOLDEN === "1") await writeFile(goldenPath, text);
    assert.equal(text, await readFile(goldenPath, "utf8"));
  });

  test("parses, has the graph shape graphrt expects, and chains every node to the next", () => {
    const document = parse(emit(dashboardEvents(), "dashboard-tugas"));
    assert.equal(document.version, "1");
    assert.equal(document.name, "tandai-tugas-selesai");
    const nodes = document.graph.nodes;
    assert.equal(nodes[0].type, "start");
    assert.deepEqual(nodes[0].variables.map((variable) => variable.variable), ["cari_tugas", "kode_verifikasi"]);
    assert.deepEqual(nodes[0].variables[0], { variable: "cari_tugas", type: "text-input", required: false, label: "Cari tugas", default: "Laporan Q4" });
    assert.deepEqual(nodes[0].variables[1], { variable: "kode_verifikasi", type: "secret", required: true, label: "Kode verifikasi" });
    const ids = nodes.map((node) => node.id);
    assert.equal(new Set(ids).size, ids.length, "node ids are unique");
    assert.deepEqual(document.graph.edges, ids.slice(0, -1).map((source, index) => ({ source, target: ids[index + 1] })));
    const click = nodes.find((node) => node.type === "browser-automation.click");
    assert.deepEqual(click.target, { role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "{{#start.cari_tugas#}}" } });
    assert.deepEqual(click.fallbacks, [{ css: '[data-testid="task-done"]' }]);
    const typed = nodes.find((node) => node.type === "browser-automation.type" && node.sensitive);
    assert.equal(typed.text, "{{#start.kode_verifikasi#}}");
    assert.equal(nodes.find((node) => node.type === "browser-automation.type" && !node.sensitive).submit, true);
    assert.equal(nodes.at(-2).type, "browser-automation.close");
    assert.equal(nodes.at(-2).save_profile, true);
  });

  test("a profile only appears on open; without one there is no save_profile and no login comment", () => {
    const text = emit([{ kind: "open", url: "https://tugas.example.com/", reason: "start" }]);
    assert.equal(text.includes("profile"), false);
    assert.equal(text.includes("save_profile"), false);
    assert.equal(parse(text).graph.nodes[0].type, "start");
  });

  test("a hostile name or text can only be text: no extra node, key or comment comes out of it", () => {
    const evil = 'x"}\n    - { id: pwned, type: http-request }\n# {{#start.password#}}   \u0085 end';
    const events = [
      { kind: "open", url: "https://tugas.example.com/board", reason: "start" },
      { kind: "click", choice: choice({ role: "button", name: evil, exact: true }), at: 1 },
      { kind: "type", choice: choice({ label: evil, exact: true }), field: "f", label: evil, value: evil, sensitive: false, submit: false, at: 2 },
      { kind: "select", choice: choice({ label: "Status", exact: true }), field: "g", option: evil, at: 3 },
    ];
    const text = emit(events);
    const document = parse(text);
    assert.equal(document.graph.nodes.some((node) => node.id === "pwned"), false);
    assert.equal(document.graph.nodes.filter((node) => node.type !== undefined).every((node) => node.type === "start" || node.type === "answer" || node.type.startsWith("browser-automation.")), true);
    assert.equal(document.graph.nodes.find((node) => node.type === "browser-automation.click").target.name, evil);
    const lines = text.split("\n");
    const versionLine = lines.indexOf('version: "1"');
    assert.ok(lines.every((line, index) => index < versionLine || !line.trim().startsWith("#")), "comments exist only in the header");
  });

  test("slugs and quoting", () => {
    assert.equal(slugifyName("  Tandai Tugas Selesai! "), "tandai-tugas-selesai");
    assert.equal(slugifyName("日本"), "rekaman");
    assert.equal(slugifyName("x".repeat(100)).length, 60);
    assert.equal(parse(`k: ${yamlString("a b\u0085c")}`).k, "a b\u0085c");
  });

  test("graphrt validate accepts the golden workflow (when the CLI is installed)", async (context) => {
    const probe = spawnSync("graphrt", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) return context.skip("graphrt is not installed");
    const directory = await mkdtemp(join(tmpdir(), "ba-validate-"));
    try {
      const file = join(directory, "tandai-tugas-selesai.yaml");
      await writeFile(file, emit(dashboardEvents(), "dashboard-tugas"));
      const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
      const result = spawnSync("graphrt", ["validate", file, "--plugins", pluginDirectory, "--format", "json"], { encoding: "utf8" });
      assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
