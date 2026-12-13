/**
 * What graphrt really hands to the plugin. For a templated string inside a nested object the host sends the rendered value
 * AND a `<key>_raw` sibling holding the template text; a recorded workflow is full of such targets
 * (`within: {role: row, has_text: "{{#start.cari_tugas#}}"}`), so they have to validate. The second test runs the real graphrt
 * CLI when it is installed and skips otherwise.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeFallbacks } from "../operations/common.mjs";
import { normalizeFieldSpecs } from "../operations/reading.mjs";
import { normalizeTarget, withoutHostRawKeys } from "../lib/target.mjs";

const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));

describe("host annotations on templated values", () => {
  test("`<key>_raw` entries are dropped; a real unknown key is still refused", () => {
    assert.deepEqual(withoutHostRawKeys({ name: "x", name_raw: "{{#start.x#}}", other_raw: "kept: no `other` beside it" }), { name: "x", other_raw: "kept: no `other` beside it" });
    const target = normalizeTarget({ role: "button", name: "Selesai", within: { role: "row", has_text: "Laporan", has_text_raw: "{{#start.q#}}" } });
    assert.equal(target.within.hasText, "Laporan");
    assert.throws(() => normalizeTarget({ css: "a", flavour_raw: "x" }), (error) => error.kind === "invalid_input");
    assert.equal(normalizeFallbacks([{ css: "a", within: { role: "row", has_text: "x", has_text_raw: "{{#start.q#}}" } }]).length, 1);
    assert.equal(normalizeFieldSpecs({ a: { role: "row", has_text: "x", has_text_raw: "{{#start.q#}}" }, a_raw: "{{#start.f#}}" }).length, 1);
  });

  test("graphrt delivers a templated nested target that the plugin accepts (real CLI)", async (context) => {
    const probe = spawnSync("graphrt", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) return context.skip("graphrt is not installed");
    const directory = await mkdtemp(join(tmpdir(), "ba-host-contract-"));
    try {
      const file = join(directory, "nested.yaml");
      await writeFile(file, [
        'version: "1"',
        "name: nested-template",
        "graph:",
        "  nodes:",
        "    - id: start",
        "      type: start",
        '      variables: [ { variable: q, type: text-input, required: false, label: "q", default: "Laporan Q4" } ]',
        '    - { id: look, type: browser-automation.extract, session: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", fields: { a: { role: row, has_text: "{{#start.q#}}" } } }',
        '    - { id: answer, type: answer, answer: "ok" }',
        "  edges:",
        "    - { source: start, target: look }",
        "    - { source: look, target: answer }",
        "",
      ].join("\n"));
      const run = spawnSync("graphrt", ["run", file, "--plugins", pluginDirectory], { encoding: "utf8", env: { ...process.env, BROWSER_AUTOMATION_ALLOWED_DOMAINS: "example.com" } });
      const output = `${run.stdout}${run.stderr}`;
      // The target was valid, so the run got as far as looking for the (unknown) session.
      assert.match(output, /session_lost/, output);
      assert.doesNotMatch(output, /_raw/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
