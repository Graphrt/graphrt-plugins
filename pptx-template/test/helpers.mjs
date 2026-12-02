/**
 * Test helpers: a small deck builder (slides from shape XML, no layouts: the filler never reads them),
 * a reader that lists slide texts, and an operation runner over temp folders.
 */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import PizZip from "pizzip";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";
import { fillDeck } from "../lib/fill-deck.mjs";
import { readDeck as readDeckWithMap } from "../lib/read-deck.mjs";
import { PptxPackage } from "../lib/pptx-package.mjs";
import { listShapes, shapeText, tableTexts } from "../lib/shapes.mjs";
import { childElements, NS, paragraphsOf, runsOf, runText, isBold, firstChild } from "../lib/xml.mjs";

export const AS_NODE = { source: "node" };
export const AS_TOOL = { source: "tool" };
const NAMESPACES = `xmlns:a="${NS.a}" xmlns:p="${NS.p}" xmlns:r="${NS.r}"`;

/** A run: `run("text", {bold: true, size: 1200})`. */
export function run(text, { bold, size } = {}) {
  const attributes = [bold === undefined ? "" : ` b="${bold ? 1 : 0}"`, size ? ` sz="${size}"` : ""].join("");
  return `<a:r><a:rPr lang="en-US"${attributes}/><a:t>${escape(text)}</a:t></a:r>`;
}

/** A paragraph from runs (strings are plain runs). */
export function paragraph(...runs) {
  return `<a:p>${runs.map((item) => (item.startsWith("<a:r>") ? item : run(item))).join("")}</a:p>`;
}

/** A text box at (x, y) inches with paragraphs (strings are one-run paragraphs). */
export function textBox(id, paragraphs, { x = 1, y = 1, width = 4, height = 1, anchor = "ctr" } = {}) {
  const body = paragraphs.map((item) => (item.startsWith("<a:p>") ? item : paragraph(item))).join("");
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Box ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>`
    + `<p:spPr><a:xfrm><a:off x="${inches(x)}" y="${inches(y)}"/><a:ext cx="${inches(width)}" cy="${inches(height)}"/></a:xfrm></p:spPr>`
    + `<p:txBody><a:bodyPr anchor="${anchor}"/><a:lstStyle/>${body}</p:txBody></p:sp>`;
}

/** A table at (x, y) inches with rows of cell texts. */
export function table(id, rows, { x = 1, y = 3 } = {}) {
  const grid = rows[0].map(() => `<a:gridCol w="${inches(1)}"/>`).join("");
  const body = rows.map((row) => `<a:tr h="${inches(0.4)}">${row.map((text) => `<a:tc><a:txBody><a:bodyPr/><a:p>${run(text)}</a:p></a:txBody><a:tcPr/></a:tc>`).join("")}</a:tr>`).join("");
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`
    + `<p:xfrm><a:off x="${inches(x)}" y="${inches(y)}"/><a:ext cx="${inches(rows[0].length)}" cy="${inches(0.4 * rows.length)}"/></p:xfrm>`
    + `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${grid}</a:tblGrid>${body}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

/** A picture at (x, y) inches with an alt text (its image is not part of the deck: the filler never reads it). */
export function picture(id, altText, { x = 0.1, y = 0.1 } = {}) {
  return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}" descr="${escape(altText)}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>`
    + `<p:blipFill><a:blip r:embed="rId99"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`
    + `<p:spPr><a:xfrm><a:off x="${inches(x)}" y="${inches(y)}"/><a:ext cx="${inches(0.5)}" cy="${inches(0.3)}"/></a:xfrm></p:spPr></p:pic>`;
}

/** Alt texts of the pictures of each slide. */
export function pictureAltTexts(bytes) {
  return new PptxPackage(bytes).slides().map((slide) => listShapes(slide.document).filter((shape) => shape.element.localName === "pic").map((shape) => shape.altText));
}

/**
 * Builds a .pptx from slides, each a list of shape XML strings.
 *
 * @param slides - Shape XML per slide (string[][])
 * @returns The deck (Buffer)
 */
export function buildDeck(slides) {
  const zip = new PizZip();
  const overrides = slides.map((_, index) => `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("");
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${NS.ct}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${overrides}</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS.rel}"><Relationship Id="rId1" Type="${NS.r}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`);
  const ids = slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`).join("");
  zip.file("ppt/presentation.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${NAMESPACES}><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`);
  zip.file("ppt/_rels/presentation.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS.rel}">${slides.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${NS.r}/slide" Target="slides/slide${index + 1}.xml"/>`).join("")}</Relationships>`);
  slides.forEach((shapes, index) => {
    zip.file(`ppt/slides/slide${index + 1}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NAMESPACES}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapes.join("")}</p:spTree></p:cSld></p:sld>`);
  });
  return zip.generate({ type: "nodebuffer" });
}

/**
 * Reads a deck back: per slide, its boxes (text, paragraphs with runs and bold) and tables.
 *
 * @param bytes - The deck (Buffer)
 * @returns `[{texts, boxes: [{name, text, anchor, paragraphs: [[{text, bold}]]}], tables}]` (object[])
 */
export function readDeck(bytes) {
  return new PptxPackage(bytes).slides().map((slide) => {
    const shapes = listShapes(slide.document);
    const boxes = shapes.filter((shape) => shape.textBody).map((shape) => ({
      name: shape.name,
      text: shapeText(shape),
      anchor: firstChild(shape.textBody, NS.a, "bodyPr")?.getAttribute("anchor") ?? null,
      bodyProperties: firstChild(shape.textBody, NS.a, "bodyPr"),
      paragraphs: paragraphsOf(shape.textBody).map((item) => runsOf(item).map((itemRun) => ({ text: runText(itemRun), bold: isBold(itemRun) }))),
      paragraphElements: paragraphsOf(shape.textBody),
    }));
    return { texts: boxes.map((box) => box.text), boxes, tables: shapes.filter((shape) => shape.table).map((shape) => tableTexts(shape.table)), partName: slide.partName, document: slide.document };
  });
}

/** Fills a deck in-process (no worker). */
export function fill(bytes, map, values) {
  return fillDeck({ bytes, map, values });
}

/** Reads a deck with a template map in-process (no worker). */
export function readWithMap(bytes, map, values) {
  return readDeckWithMap({ bytes, map, values });
}

/**
 * Creates temp folders and an operation runner whose fill and read run in-process (or in the real worker with `worker: true`).
 *
 * @param options - `{environment, worker}` (object)
 * @param work - `async ({runOperation, inputDirectory, outputDirectory, outsideDirectory}) => void` (function)
 */
export async function withDeckRunner({ environment = {}, worker = false } = {}, work) {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-pptx-test-")));
  const directories = { inputDirectory: join(baseDirectory, "in"), outputDirectory: join(baseDirectory, "out"), outsideDirectory: join(baseDirectory, "outside") };
  for (const directory of Object.values(directories)) await mkdir(directory);
  const tasks = { fill: fillDeck, read: readDeckWithMap };
  const runTask = async (task, payload) => tasks[task]({ bytes: Buffer.from(payload.bytes), map: payload.map, values: payload.values });
  const runOperation = createOperationRunner(createPluginDefinition(worker ? {} : { runTask }), {
    PPTX_TEMPLATE_INPUT_DIRS: directories.inputDirectory,
    PPTX_TEMPLATE_OUTPUT_DIR: directories.outputDirectory,
    ...environment,
  });
  try {
    return await work({ runOperation, ...directories });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true });
  }
}

/** Inches to EMU. */
export function inches(value) {
  return Math.round(value * 914400);
}

function escape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export { childElements };
