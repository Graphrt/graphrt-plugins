/**
 * Hostile files and tool classification: zip bombs (honest and lying), XML entities, template code injection,
 * and the effects the manifest declares for tools. Fixtures are generated; nothing binary is committed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import PizZip from "pizzip";
import { buildManifest } from "../lib/shared/operations.mjs";
import { pluginDefinition } from "../definition.mjs";
import { assertZipWithinLimits } from "../lib/zip-inspection.mjs";
import { createWorkerLauncher } from "../lib/worker-launcher.mjs";
import { AS_TOOL, INVOICE_VALUES, SKIP_WITHOUT_LIBRARIES, buildDocx, readDocxParagraphs, withDocumentRunner } from "./helpers.mjs";

const options = { skip: SKIP_WITHOUT_LIBRARIES };
const CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

// Rewrites the uncompressed size every entry of the zip declares about itself.
function declareUncompressedSize(zipBytes, declaredSize) {
  const patched = Buffer.from(zipBytes);
  for (let offset = patched.indexOf(CENTRAL_DIRECTORY_SIGNATURE); offset !== -1; offset = patched.indexOf(CENTRAL_DIRECTORY_SIGNATURE, offset + 4)) patched.writeUInt32LE(declaredSize, offset + 24);
  return patched;
}

// A .docx whose document.xml is `megabytes` of the same letter: tiny once compressed.
function buildInflatingDocx(megabytes) {
  const zip = new PizZip(buildDocx({ paragraphs: ["x"] }));
  const xml = zip.file("word/document.xml").asText().replace("<w:body>", `<w:body><w:p><w:r><w:t>${"A".repeat(megabytes * 1024 * 1024)}</w:t></w:r></w:p>`);
  zip.file("word/document.xml", xml);
  return zip.generate({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 } });
}

test("zip limits: a zip that declares too much, too many parts or zip64 sizes is refused before unpacking", options, () => {
  const small = buildDocx({ paragraphs: ["x"] });
  assert.doesNotThrow(() => assertZipWithinLimits(small, { maxUnzippedBytes: 1024 * 1024, maxEntries: 50 }));
  assert.throws(() => assertZipWithinLimits(small, { maxUnzippedBytes: 1024 * 1024, maxEntries: 2 }), { kind: "invalid_input", message: /parts/ });
  assert.throws(() => assertZipWithinLimits(declareUncompressedSize(small, 300 * 1024 * 1024), { maxUnzippedBytes: 200 * 1024 * 1024, maxEntries: 50 }), { kind: "invalid_input", message: /unpack/ });
  assert.throws(() => assertZipWithinLimits(declareUncompressedSize(small, 0xffffffff), { maxUnzippedBytes: 200 * 1024 * 1024, maxEntries: 50 }), { kind: "invalid_input", message: /zip64/ });
  assert.throws(() => assertZipWithinLimits(Buffer.from("PK\u0003\u0004 and then nothing like a zip directory at all"), { maxUnzippedBytes: 1, maxEntries: 1 }), { kind: "invalid_input" });
});

test("fill_docx: a zip bomb is refused, also one whose directory lies about its sizes (the worker's memory budget stops it)", options, () =>
  withDocumentRunner({ runTask: createWorkerLauncher(), environment: { DOCUMENT_TEMPLATES_MAX_MEMORY_MB: "128" } }, async ({ runOperation, inputDirectory }) => {
    const bomb = buildInflatingDocx(240);
    assert.ok(bomb.length < 2 * 1024 * 1024, `the fixture should be small once compressed, got ${bomb.length}`);
    await writeFile(join(inputDirectory, "honest.docx"), bomb);
    await writeFile(join(inputDirectory, "lying.docx"), declareUncompressedSize(bomb, 1000));
    await assert.rejects(runOperation("fill_docx", { template: "honest.docx", values: INVOICE_VALUES }, AS_TOOL), { kind: "invalid_input", message: /unpack to/ });
    await assert.rejects(runOperation("fill_docx", { template: "lying.docx", values: INVOICE_VALUES }, AS_TOOL), (error) => error.kind === "invalid_input" && /budget/.test(error.message));
  }));

test("fill_docx: a DOCTYPE with entities (billion laughs, a file:// entity) is refused and nothing is read from disk", options, () =>
  withDocumentRunner({ runTask: createWorkerLauncher() }, async ({ runOperation, inputDirectory }) => {
    const entities = '<!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY x SYSTEM "file:///etc/hostname">]>';
    const zip = new PizZip(buildDocx({ paragraphs: ["hi"] }));
    zip.file("word/document.xml", zip.file("word/document.xml").asText().replace("?><w:document", `?>${entities}<w:document`).replace("<w:body>", "<w:body><w:p><w:r><w:t>&b;&x;</w:t></w:r></w:p>"));
    await writeFile(join(inputDirectory, "entities.docx"), zip.generate({ type: "nodebuffer" }));
    await assert.rejects(runOperation("fill_docx", { template: "entities.docx", values: INVOICE_VALUES }, AS_TOOL), { kind: "invalid_input" });
  }));

test("fill_docx: placeholders reach only the values, never prototypes or code; a value with markup stays text", options, () =>
  withDocumentRunner({}, async ({ runOperation, inputDirectory }) => {
    // A name that is merely absent from the values is an empty text: the process environment is not reachable.
    await writeFile(join(inputDirectory, "env.docx"), buildDocx({ paragraphs: ["[{{process.env.HOME}}][{{env.PATH}}]"] }));
    const filled = await runOperation("fill_docx", { template: "env.docx", values: INVOICE_VALUES }, AS_TOOL);
    assert.deepEqual(readDocxParagraphs(await readFile(filled.data.path)), ["[][]"]);
    for (const [index, placeholder] of ["{{constructor.name}}", "{{__proto__}}", "{{client.constructor}}", "{{require('fs')}}", "{{@raw}}"].entries()) {
      await writeFile(join(inputDirectory, `bad${index}.docx`), buildDocx({ paragraphs: [placeholder] }));
      await assert.rejects(runOperation("fill_docx", { template: `bad${index}.docx`, values: { ...INVOICE_VALUES, raw: "<w:p/>" } }, AS_TOOL), { kind: "invalid_input" }, placeholder);
    }
  }));

test("tool effects: reading operations are read, everything that saves a file, a number or the look is write, and nothing sends or pays", () => {
  const effectsOf = Object.fromEntries(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool.effects]));
  assert.deepEqual(Object.keys(effectsOf).sort(), ["check_values", "describe_template", "fill_docx", "fill_pdf_form", "list_templates", "next_number", "render_pdf", "save_brand", "save_template_copy", "show_brand"]);
  for (const name of ["list_templates", "describe_template", "show_brand", "check_values"]) assert.deepEqual(effectsOf[name], ["read"], name);
  for (const name of ["next_number", "save_template_copy", "save_brand", "render_pdf", "fill_pdf_form", "fill_docx"]) assert.deepEqual(effectsOf[name], ["write"], name);
});
