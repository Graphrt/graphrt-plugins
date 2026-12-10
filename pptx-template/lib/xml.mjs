/**
 * DrawingML text helpers on xmldom elements: paragraph and run text, and the
 * edits the filler makes. Every edit changes the text of existing runs and
 * paragraphs (or clones one), so fonts, sizes, colours and bullets stay as
 * the template has them.
 */
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { invalidInput } from "./errors.mjs";

export const NS = {
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  rel: "http://schemas.openxmlformats.org/package/2006/relationships",
  ct: "http://schemas.openxmlformats.org/package/2006/content-types",
};

/**
 * Parses an XML part.
 *
 * @param text - XML text (string)
 * @param partName - Part name, for the error message (string)
 * @returns Document
 * @throws PluginError kind `invalid_input` - When the part is not well-formed XML
 */
export function parseXml(text, partName) {
  const problems = [];
  const document = new DOMParser({ onError: (level, message) => { if (level !== "warning") problems.push(message); } }).parseFromString(text, "application/xml");
  if (problems.length > 0) throw invalidInput(`The template part ${partName} is not valid XML: ${problems[0]}`);
  return document;
}

/** Serialises a document back to XML text. */
export function serializeXml(document) {
  return new XMLSerializer().serializeToString(document);
}

/** Element children of `element` with namespace `namespace` and local name `localName` (any name when omitted). */
export function childElements(element, namespace, localName) {
  const found = [];
  for (let child = element?.firstChild; child; child = child.nextSibling) {
    if (child.nodeType !== 1) continue;
    if (namespace && child.namespaceURI !== namespace) continue;
    if (localName && child.localName !== localName) continue;
    found.push(child);
  }
  return found;
}

/** First element child with that namespace and local name, or null. */
export function firstChild(element, namespace, localName) {
  return childElements(element, namespace, localName)[0] ?? null;
}

/** Paragraphs (`a:p`) of a text body. */
export function paragraphsOf(textBody) {
  return childElements(textBody, NS.a, "p");
}

/** Text runs (`a:r`) of a paragraph. */
export function runsOf(paragraph) {
  return childElements(paragraph, NS.a, "r");
}

/** Text of a run (`a:r`) or field (`a:fld`). */
export function runText(run) {
  return firstChild(run, NS.a, "t")?.textContent ?? "";
}

/** Sets the text of a run, creating its `a:t` when the run has none. */
export function setRunText(run, text) {
  let textElement = firstChild(run, NS.a, "t");
  if (!textElement) {
    textElement = run.ownerDocument.createElementNS(NS.a, "a:t");
    run.appendChild(textElement);
  }
  while (textElement.firstChild) textElement.removeChild(textElement.firstChild);
  textElement.appendChild(run.ownerDocument.createTextNode(text));
}

/** Text of a paragraph: runs and fields, a line break as "\v" (as PowerPoint's text model reads it). */
export function paragraphText(paragraph) {
  let text = "";
  for (const child of childElements(paragraph, NS.a)) {
    if (child.localName === "r" || child.localName === "fld") text += runText(child);
    else if (child.localName === "br") text += "\v";
  }
  return text;
}

/** Text of a text body: its paragraphs joined with "\n". */
export function bodyText(textBody) {
  return paragraphsOf(textBody).map(paragraphText).join("\n");
}

/** Whether a run is bold (`b="1"` or `b="true"` on its `a:rPr`). */
export function isBold(run) {
  const bold = firstChild(run, NS.a, "rPr")?.getAttribute("b");
  return bold === "1" || bold === "true";
}

/** Sets or clears bold on a run (`a:rPr b="0|1"`). */
export function setBold(run, bold) {
  let properties = firstChild(run, NS.a, "rPr");
  if (!properties) {
    properties = run.ownerDocument.createElementNS(NS.a, "a:rPr");
    run.insertBefore(properties, run.firstChild);
  }
  properties.setAttribute("b", bold ? "1" : "0");
}

/** Removes an element from its parent. */
export function removeElement(element) {
  element.parentNode?.removeChild(element);
}

/** Inserts a deep copy of `element` right after it and returns the copy. */
export function cloneAfter(element) {
  const copy = element.cloneNode(true);
  element.parentNode.insertBefore(copy, element.nextSibling);
  return copy;
}

/**
 * The paragraphs and table cells a fill wrote, even with the text they already had: a value of this month that is the same as
 * last month's (a control group of 2,600 customers both months) is this month's, and `report_unchanged` does not flag it.
 */
export const WRITTEN = new WeakSet();

/**
 * Replaces the whole text of a paragraph, keeping the first run's formatting: line breaks and fields are
 * removed, the first run gets the text, the other runs go.
 *
 * @param paragraph - `a:p` element
 * @param text - New text (string)
 */
export function setParagraphText(paragraph, text) {
  WRITTEN.add(paragraph);
  for (const child of childElements(paragraph, NS.a)) {
    if (child.localName === "br" || child.localName === "fld") removeElement(child);
  }
  const runs = runsOf(paragraph);
  if (runs.length === 0) {
    const run = paragraph.ownerDocument.createElementNS(NS.a, "a:r");
    setRunText(run, text);
    paragraph.insertBefore(run, firstChild(paragraph, NS.a, "endParaRPr"));
    return;
  }
  setRunText(runs[0], text);
  for (const extra of runs.slice(1)) removeElement(extra);
}

/**
 * Replaces the whole text of a text body. The first paragraph gets the first line (its formatting kept),
 * further lines are copies of it, and the template's other paragraphs are removed.
 *
 * @param textBody - `p:txBody` or `a:txBody` element
 * @param text - New text; "\n" separates paragraphs (string)
 */
export function setBodyText(textBody, text) {
  const paragraphs = paragraphsOf(textBody);
  const lines = String(text).split("\n");
  setParagraphText(paragraphs[0], lines[0]);
  for (const extra of paragraphs.slice(1)) removeElement(extra);
  let previous = paragraphs[0];
  for (const line of lines.slice(1)) {
    previous = cloneAfter(previous);
    setParagraphText(previous, line);
  }
}

/**
 * Builds a regular expression that finds a label at the start of a paragraph: case-insensitive, any
 * whitespace between its words, an optional colon after it when the label has one.
 *
 * @param label - e.g. "Overall performance:" or "Store A" (string)
 * @returns RegExp
 */
export function labelPattern(label) {
  const trimmed = String(label).trim();
  const hasColon = trimmed.endsWith(":");
  const words = (hasColon ? trimmed.slice(0, -1) : trimmed).trim().split(/\s+/).map(escapeRegExp);
  return new RegExp(`^\\s*${words.join("\\s+")}${hasColon ? "\\s*:" : ""}`, "i");
}

/** Escapes a text for use inside a regular expression. */
export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces the text after a label in a paragraph ("Topic: Awareness" -> "Topic: <value>"). The runs of
 * the label stay; the value goes into the first run that held text after the label, so a bold value stays
 * bold, and the runs after it are removed.
 *
 * @param paragraph - `a:p` element
 * @param pattern - From labelPattern (RegExp)
 * @param value - New text (string)
 * @returns Whether the paragraph starts with the label (boolean)
 */
export function setTextAfterLabel(paragraph, pattern, value) {
  const runs = runsOf(paragraph);
  const texts = runs.map(runText);
  const match = pattern.exec(texts.join(""));
  if (!match) return false;
  for (const child of childElements(paragraph, NS.a)) {
    if (child.localName === "br" || child.localName === "fld") removeElement(child);
  }
  const labelEnd = match.index + match[0].length;
  let offset = 0;
  let labelRunIndex = 0;
  for (; labelRunIndex < runs.length; labelRunIndex += 1) {
    if (offset + texts[labelRunIndex].length >= labelEnd) break;
    offset += texts[labelRunIndex].length;
  }
  const labelRun = runs[labelRunIndex];
  const cut = labelEnd - offset;
  const head = texts[labelRunIndex].slice(0, cut);
  const tail = texts[labelRunIndex].slice(cut);
  const rest = runs.slice(labelRunIndex + 1);
  if (tail.trim()) {
    setRunText(labelRun, `${head.trimEnd()} ${value}`);
    rest.forEach(removeElement);
    return true;
  }
  const valueIndex = rest.findIndex((run) => runText(run).trim());
  if (valueIndex === -1) {
    setRunText(labelRun, `${head.trimEnd()} ${value}`);
    rest.forEach(removeElement);
    return true;
  }
  const spaced = texts[labelRunIndex].endsWith(" ") || rest.slice(0, valueIndex).some((run) => runText(run) && !runText(run).trim());
  setRunText(rest[valueIndex], spaced ? value : ` ${value}`);
  rest.slice(valueIndex + 1).forEach(removeElement);
  return true;
}

/**
 * Finds a labelled section of a text body: the first paragraph that starts with the label, and the
 * paragraphs below it up to the next section label (or the end of the box).
 *
 * @param textBody - Text body element
 * @param pattern - The section's label pattern (RegExp)
 * @param boundaries - Label patterns of every section of the box, where a section ends (RegExp[])
 * @returns `{header, body}`: the label's paragraph and the body paragraphs, or null when the label is missing (object | null)
 */
export function findSection(textBody, pattern, boundaries) {
  const paragraphs = paragraphsOf(textBody);
  const start = paragraphs.findIndex((paragraph) => pattern.test(paragraphText(paragraph)));
  if (start === -1) return null;
  let end = paragraphs.findIndex((paragraph, index) => index > start && boundaries.some((boundary) => boundary.test(paragraphText(paragraph))));
  if (end === -1) end = paragraphs.length;
  return { header: paragraphs[start], body: paragraphs.slice(start + 1, end) };
}

/**
 * Fills one labelled section of a text body ("Overall performance:" and the text that belongs to it). The
 * section's text is inline after the label, or in the paragraphs below it up to the next section label.
 * Body paragraphs are reused, removed or cloned so there is one paragraph per line.
 *
 * @param textBody - Text body element
 * @param pattern - The section's label pattern (RegExp)
 * @param boundaries - Label patterns of every section of the box, where a section ends (RegExp[])
 * @param lines - The section's lines (string[], at least one)
 * @returns Whether the label was found (boolean)
 */
export function fillSection(textBody, pattern, boundaries, lines) {
  const section = findSection(textBody, pattern, boundaries);
  if (!section) return false;
  const { header, body } = section;
  const headerRuns = runsOf(header);
  let splitAt = headerRuns.length;
  let hadTail = false;
  for (const [index, run] of headerRuns.entries()) {
    const text = runText(run);
    if (!text.includes(":")) continue;
    splitAt = index + 1;
    const colon = text.indexOf(":");
    if (text.slice(colon + 1).trim()) {
      // "SKU performance: the top SKU" in one run: keep the label, the rest is the template's text.
      setRunText(run, `${text.slice(0, colon)}: `);
      hadTail = true;
    }
    break;
  }
  const inline = hadTail || headerRuns.slice(splitAt).map(runText).join("").trim() !== "";
  if (inline) {
    fillInlineSection(header, headerRuns, splitAt, body, lines);
    return true;
  }
  if (body.length === 0) {
    for (const line of [...lines].reverse()) {
      const copy = cloneAfter(header);
      setParagraphText(copy, line);
      runsOf(copy).forEach((run) => setBold(run, false));
    }
    return true;
  }
  body.forEach((paragraph, index) => { if (index < lines.length) setParagraphText(paragraph, lines[index]); });
  body.slice(lines.length).forEach(removeElement);
  const last = body[Math.min(lines.length, body.length) - 1];
  for (const line of lines.slice(body.length).reverse()) setParagraphText(cloneAfter(last), line);
  return true;
}

function fillInlineSection(header, headerRuns, splitAt, body, lines) {
  let rest = headerRuns.slice(splitAt);
  const labelRun = headerRuns[splitAt - 1];
  if (rest.length === 0) {
    // The body lived in the label run: give it a run of its own, not bold.
    const bodyRun = cloneAfter(labelRun);
    setBold(bodyRun, false);
    rest = [bodyRun];
  }
  const firstBody = rest.find((run) => !isBold(run)) ?? rest[0];
  setRunText(firstBody, runText(labelRun).endsWith(" ") ? lines[0] : ` ${lines[0]}`);
  rest.filter((run) => run !== firstBody).forEach(removeElement);
  body.forEach(removeElement);
  for (const line of lines.slice(1).reverse()) setParagraphText(cloneAfter(header), line);
}
