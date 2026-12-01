import { test } from "node:test";
import assert from "node:assert/strict";
import { fillSection, labelPattern, paragraphsOf, setTextAfterLabel } from "../lib/xml.mjs";
import { buildDeck, paragraph, readDeck, run, textBox } from "./helpers.mjs";

function boxOf(paragraphs) {
  const [slide] = readDeck(buildDeck([[textBox(2, paragraphs)]]));
  const box = slide.boxes[0];
  return { box, textBody: box.paragraphElements[0].parentNode, runs: () => paragraphsOf(box.paragraphElements[0].parentNode).map((item) => [...item.getElementsByTagNameNS("http://schemas.openxmlformats.org/drawingml/2006/main", "r")].map((element) => element.textContent)) };
}

test("the text after a label replaces the value run and keeps the label's runs", () => {
  const cases = [
    [paragraph(run("Topic: "), run("Awareness")), "Topic:", "Promotions", ["Topic: ", "Promotions"]],
    [paragraph(run("Topic: Awareness")), "Topic:", "Promotions", ["Topic: Promotions"]],
    [paragraph(run("CTR:"), run(" "), run("0.85%", { bold: true })), "CTR:", "1.20%", ["CTR:", " ", "1.20%"]],
    [paragraph(run("Sent Date:"), run(" 2026-10-20 "), run("- "), run("17:45")), "Sent Date:", "2026-11-03", ["Sent Date:", " 2026-11-03"]],
    [paragraph(run("Segment: ")), "Segment:", "Loyal", ["Segment: Loyal"]],
    [paragraph(run("Store A", { bold: true }), run(" grew 5%.")), "Store A", "fell 2%.", ["Store A", " fell 2%."]],
    [paragraph(run("Store B ", { bold: true }), run("held steady.")), "Store B", "grew.", ["Store B ", "grew."]],
  ];
  for (const [xml, label, value, expected] of cases) {
    const { box, runs } = boxOf([xml]);
    assert.equal(setTextAfterLabel(box.paragraphElements[0], labelPattern(label), value), true, label);
    assert.deepEqual(runs()[0], expected, label);
  }
  const { box } = boxOf([paragraph("Other: x")]);
  assert.equal(setTextAfterLabel(box.paragraphElements[0], labelPattern("Topic:"), "y"), false);
});

test("a section's lines replace its body paragraphs, inline or below its label", () => {
  const { textBody, runs } = boxOf([
    paragraph(run("Overall performance:", { bold: true })),
    paragraph("old 1"),
    paragraph("old 2"),
    paragraph(run("Promo performance: ", { bold: true }), run("old promo")),
    paragraph(run("SKU performance: old sku in the label run", { bold: true })),
  ]);
  const labels = ["Overall performance:", "Promo performance:", "SKU performance:"].map(labelPattern);
  assert.equal(fillSection(textBody, labels[0], labels, ["new 1", "new 2", "new 3"]), true);
  assert.equal(fillSection(textBody, labels[1], labels, ["promo line", "promo second"]), true);
  assert.equal(fillSection(textBody, labels[2], labels, ["sku line"]), true);
  assert.equal(fillSection(textBody, labelPattern("Missing:"), labels, ["x"]), false);
  assert.deepEqual(runs(), [
    ["Overall performance:"], ["new 1"], ["new 2"], ["new 3"],
    ["Promo performance: ", "promo line"], ["promo second"],
    ["SKU performance: ", "sku line"],
  ]);
});

test("a section without body paragraphs gets copies of its label paragraph, not bold", () => {
  const { textBody } = boxOf([paragraph(run("Summary:", { bold: true }))]);
  fillSection(textBody, labelPattern("Summary:"), [labelPattern("Summary:")], ["first", "second"]);
  const texts = paragraphsOf(textBody).map((item) => item.textContent);
  assert.deepEqual(texts, ["Summary:", "first", "second"]);
  const bold = paragraphsOf(textBody).slice(1).map((item) => item.getElementsByTagNameNS("http://schemas.openxmlformats.org/drawingml/2006/main", "rPr")[0].getAttribute("b"));
  assert.deepEqual(bold, ["0", "0"]);
});
