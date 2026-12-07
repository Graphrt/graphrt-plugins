/** Hostile templates: zip bombs (declared size, entry count), XML entities (XXE, entity expansion), template maps over the cap. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import PizZip from "pizzip";
import { assertZipWithinLimits } from "../lib/zip-inspection.mjs";
import { parseXml } from "../lib/xml.mjs";
import { AS_TOOL, buildDeck, textBox, withDeckRunner } from "./helpers.mjs";

test("a zip whose declared contents are over the limits is refused before unpacking", () => {
  const zip = new PizZip();
  zip.file("a.xml", "x".repeat(100000));
  zip.file("b.xml", "y");
  const bytes = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
  assert.throws(() => assertZipWithinLimits(bytes, { maxUnzippedBytes: 1000, maxEntries: 10 }), { kind: "invalid_input", message: /would unpack to 100001 bytes/ });
  assert.throws(() => assertZipWithinLimits(bytes, { maxUnzippedBytes: 1e9, maxEntries: 1 }), { kind: "invalid_input", message: /has 2 parts/ });
  assert.doesNotThrow(() => assertZipWithinLimits(bytes, { maxUnzippedBytes: 1e9, maxEntries: 10 }));
});

test("truncated or non-zip bytes are refused with a plain message", () => {
  const bytes = buildDeck([[textBox(2, ["x"])]]);
  assert.throws(() => assertZipWithinLimits(bytes.subarray(0, bytes.length - 30), { maxUnzippedBytes: 1e9, maxEntries: 10 }), { kind: "invalid_input" });
  assert.throws(() => assertZipWithinLimits(Buffer.from("not a zip at all, just text"), { maxUnzippedBytes: 1e9, maxEntries: 10 }), { kind: "invalid_input", message: /not a zip/ });
});

test("the fill operation refuses a template over PPTX_TEMPLATE_MAX_UNZIPPED_BYTES", async () => {
  await withDeckRunner({ environment: { PPTX_TEMPLATE_MAX_UNZIPPED_BYTES: "1048576" } }, async ({ runOperation, inputDirectory }) => {
    const zip = new PizZip(buildDeck([[textBox(2, ["x"])]]));
    zip.file("ppt/media/big.bin", Buffer.alloc(2 * 1024 * 1024));
    await writeFile(join(inputDirectory, "bomb.pptx"), zip.generate({ type: "nodebuffer", compression: "DEFLATE" }));
    await assert.rejects(runOperation("fill", { template: "bomb.pptx" }, AS_TOOL), { kind: "invalid_input", message: /PPTX_TEMPLATE_MAX_UNZIPPED_BYTES/ });
  });
});

test("XML with external or nested entities is not expanded: files are never read and the part is refused", () => {
  const external = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><r>&x;</r>`;
  assert.throws(() => parseXml(external, "ppt/slides/slide1.xml"), { kind: "invalid_input", message: /not valid XML/ });
  const nested = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]><r>&b;</r>`;
  assert.throws(() => parseXml(nested, "ppt/slides/slide1.xml"), { kind: "invalid_input" });
});

test("a template map file over 1 MiB is refused", async () => {
  await withDeckRunner({}, async ({ runOperation, inputDirectory }) => {
    await writeFile(join(inputDirectory, "t.pptx"), buildDeck([[textBox(2, ["x"])]]));
    await writeFile(join(inputDirectory, "huge.yaml"), `# ${"x".repeat(1024 * 1024 + 10)}\nslides: []\n`);
    await assert.rejects(runOperation("fill", { template: "t.pptx", map: "huge.yaml" }, AS_TOOL), { kind: "invalid_input", message: /over 1 MiB/ });
  });
});
