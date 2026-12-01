import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AS_NODE, AS_TOOL, buildDeck, readDeck, textBox, withDeckRunner } from "./helpers.mjs";
import { pluginDefinition } from "../definition.mjs";
import { checkOutputName } from "../lib/named-output.mjs";

const EXAMPLES = new URL("../examples/", import.meta.url);

test("fill saves the deck under a new generated name and returns the QC report", async () => {
  await withDeckRunner({}, async ({ runOperation, inputDirectory, outputDirectory }) => {
    await writeFile(join(inputDirectory, "report.pptx"), buildDeck([[textBox(2, ["Hello {{name}}"])]]));
    const { data } = await runOperation("fill", { template: "report.pptx", values: { name: "Ana" } }, AS_TOOL);
    assert.match(data.file_name, /^report-filled-\d{8}-\d{6}-[0-9a-f]{8}\.pptx$/);
    assert.equal(data.deck, join(outputDirectory, data.file_name));
    assert.deepEqual(readDeck(await readFile(data.deck))[0].texts, ["Hello Ana"]);
    assert.equal(data.errors, 0);
    assert.match(data.report, /^# Deck QC: report-filled-/);
    assert.match(data.report, /- none/);
  });
});

test("the example workflows' inputs work end to end: store slides copied per store, map read from YAML", async () => {
  await withDeckRunner({}, async ({ runOperation, inputDirectory }) => {
    for (const file of ["template.pptx", "map.yaml", "values.json"]) await copyFile(new URL(`store-sales/${file}`, EXAMPLES), join(inputDirectory, file));
    const values = JSON.parse(await readFile(join(inputDirectory, "values.json"), "utf8"));
    const { data } = await runOperation("fill", { template: "template.pptx", map: "map.yaml", values, output_name: "store-sales-2026-11" }, AS_NODE);
    assert.equal(data.file_name, "store-sales-2026-11.pptx");
    assert.equal(data.slides, 4);
    const slides = readDeck(await readFile(data.deck));
    assert.deepEqual(slides.map((slide) => slide.texts[0]), ["Store Sales Report", "Store North", "Store South", "Summary"]);
    assert.deepEqual(slides[2].tables[0][1], ["Sandals", "290", "$8,700"]);
    assert.equal(data.errors, 1, "South's headline is marked [QC]");
  });
});

test("an existing output name is kept unless a node asks to overwrite; the template is never replaced", async () => {
  await withDeckRunner({}, async ({ runOperation, inputDirectory, outputDirectory }) => {
    await writeFile(join(inputDirectory, "t.pptx"), buildDeck([[textBox(2, ["{{v}}"])]]));
    const args = { template: "t.pptx", values: { v: "one" }, output_name: "deck.pptx" };
    await runOperation("fill", args, AS_NODE);
    await assert.rejects(runOperation("fill", { ...args, values: { v: "two" } }, AS_NODE), /already exists/);
    await assert.rejects(runOperation("fill", { ...args, if_exists: "overwrite" }, AS_TOOL), { kind: "permission_denied" });
    const { data } = await runOperation("fill", { ...args, values: { v: "two" }, if_exists: "overwrite" }, AS_NODE);
    assert.equal(data.replaced, true);
    assert.deepEqual(readDeck(await readFile(join(outputDirectory, "deck.pptx")))[0].texts, ["two"]);
    assert.deepEqual((await readdir(outputDirectory)).filter((name) => name.startsWith(".")), [], "no staging file left");
    await copyFile(join(inputDirectory, "t.pptx"), join(outputDirectory, "t.pptx"));
    await assert.rejects(runOperation("fill", { template: join(outputDirectory, "t.pptx"), values: { v: "x" }, output_name: "t.pptx", if_exists: "overwrite" }, AS_NODE), /replace the template/);
  });
});

test("files outside the allowed folders, other file types and bad names are refused", async () => {
  await withDeckRunner({}, async ({ runOperation, inputDirectory, outsideDirectory }) => {
    await writeFile(join(outsideDirectory, "secret.pptx"), buildDeck([[textBox(2, ["x"])]]));
    await symlink(join(outsideDirectory, "secret.pptx"), join(inputDirectory, "link.pptx"));
    await writeFile(join(inputDirectory, "notes.txt"), "x");
    await writeFile(join(inputDirectory, "broken.pptx"), "not a zip");
    await assert.rejects(runOperation("fill", { template: join(outsideDirectory, "secret.pptx") }, AS_TOOL), { kind: "not_found" });
    await assert.rejects(runOperation("fill", { template: "link.pptx" }, AS_TOOL), { kind: "not_found" });
    await assert.rejects(runOperation("fill", { template: "notes.txt" }, AS_TOOL), /must be a \.pptx file/);
    await assert.rejects(runOperation("fill", { template: "broken.pptx" }, AS_TOOL), /not a PowerPoint \.pptx file/);
    await assert.rejects(runOperation("fill", { template: "broken.pptx", output_name: "../x" }, AS_NODE), /plain file name/);
  });
  assert.equal(checkOutputName("report 2026-11"), "report 2026-11.pptx");
  assert.throws(() => checkOutputName("report.pdf"), /must end in \.pptx/);
  assert.throws(() => checkOutputName(".hidden"), /plain file name/);
});

test("without the folder settings the call says what to set up", async () => {
  await withDeckRunner({ environment: { PPTX_TEMPLATE_INPUT_DIRS: "" , PPTX_TEMPLATE_OUTPUT_DIR: "" } }, async ({ runOperation }) => {
    await assert.rejects(runOperation("fill", { template: "x.pptx" }, AS_NODE), { kind: "setup_required" });
  });
});

test("the fill runs in the worker process too", async () => {
  await withDeckRunner({ worker: true }, async ({ runOperation, inputDirectory }) => {
    await writeFile(join(inputDirectory, "t.pptx"), buildDeck([[textBox(2, ["{{v}}"])]]));
    const { data } = await runOperation("fill", { template: "t.pptx", values: { v: "from the worker" } }, AS_NODE);
    assert.deepEqual(readDeck(await readFile(data.deck))[0].texts, ["from the worker"]);
  });
});

test("the manifest asks for no network and no secrets", () => {
  assert.equal(pluginDefinition.localOnly, true);
  assert.equal(pluginDefinition.noCredentials, true);
  assert.deepEqual(pluginDefinition.operations.map((operation) => operation.name), ["fill", "read"]);
});
