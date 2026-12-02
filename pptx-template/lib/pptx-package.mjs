/**
 * A .pptx package in memory: its slides in presentation order, slide copies and removal, and writing the
 * package back. Parts the filler does not change are written back byte for byte.
 */
import PizZip from "pizzip";
import { posix } from "node:path";
import { invalidInput } from "./errors.mjs";
import { childElements, firstChild, NS, parseXml, serializeXml } from "./xml.mjs";

const SLIDE_TYPE = `${NS.r}/slide`;
const NOTES_TYPE = `${NS.r}/notesSlide`;
const SLIDE_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const SHARED_PART_TYPES = ["chart", "diagramData", "oleObject", "package"];

export class PptxPackage {
  /**
   * @param bytes - The .pptx file (Buffer)
   * @throws PluginError kind `invalid_input` - When it is not a PowerPoint file
   */
  constructor(bytes) {
    try {
      this.zip = new PizZip(bytes);
    } catch {
      throw invalidInput("The template is not a .pptx file (it cannot be unzipped)");
    }
    if (!this.zip.file("ppt/presentation.xml")) throw invalidInput("The template is not a PowerPoint .pptx file (no ppt/presentation.xml)");
    this.documents = new Map();
  }

  /** Parsed XML of a part (cached; changes are written back by toBuffer). */
  xml(partName) {
    if (!this.documents.has(partName)) {
      const file = this.zip.file(partName);
      if (!file) throw invalidInput(`The template has no part ${partName}`);
      this.documents.set(partName, parseXml(file.asText(), partName));
    }
    return this.documents.get(partName);
  }

  /** Relationships of a part: `[{id, type, target, element}]` with targets resolved to part names. */
  relationships(partName) {
    const relsName = relationshipsPartName(partName);
    if (!this.zip.file(relsName)) return [];
    return childElements(this.xml(relsName).documentElement, NS.rel, "Relationship").map((element) => ({
      id: element.getAttribute("Id"),
      type: element.getAttribute("Type"),
      external: element.getAttribute("TargetMode") === "External",
      target: element.getAttribute("TargetMode") === "External" ? element.getAttribute("Target") : resolveTarget(partName, element.getAttribute("Target")),
      element,
    }));
  }

  /** Slides in presentation order: `[{partName, document, sldId}]`. */
  slides() {
    const presentation = this.xml("ppt/presentation.xml");
    const list = firstChild(presentation.documentElement, NS.p, "sldIdLst");
    const byId = new Map(this.relationships("ppt/presentation.xml").map((relationship) => [relationship.id, relationship]));
    return childElements(list, NS.p, "sldId").map((sldId) => {
      const partName = byId.get(sldId.getAttributeNS(NS.r, "id"))?.target;
      if (!partName) throw invalidInput("The template's slide list names a slide that is missing");
      return { partName, document: this.xml(partName), sldId };
    });
  }

  /**
   * Copies a slide and inserts the copy right after `after`. The copy shares the slide's layout and pictures;
   * its speaker notes are left out.
   *
   * @param source - Slide to copy, from slides() (object)
   * @param after - Slide the copy follows (object)
   * @returns `{slide, sharedParts}`: the new slide and how many charts or embedded objects it shares with the source (object)
   */
  duplicateSlide(source, after) {
    const partName = this.nextSlidePartName();
    this.zip.file(partName, serializeXml(source.document));
    this.documents.set(partName, parseXml(serializeXml(source.document), partName));
    let sharedParts = 0;
    const sourceRels = relationshipsPartName(source.partName);
    if (this.zip.file(sourceRels)) {
      const rels = parseXml(serializeXml(this.xml(sourceRels)), sourceRels);
      for (const element of childElements(rels.documentElement, NS.rel, "Relationship")) {
        const type = element.getAttribute("Type");
        if (type === NOTES_TYPE) element.parentNode.removeChild(element);
        else if (SHARED_PART_TYPES.some((shared) => type.endsWith(`/${shared}`))) sharedParts += 1;
      }
      const relsName = relationshipsPartName(partName);
      this.zip.file(relsName, serializeXml(rels));
      this.documents.set(relsName, rels);
    }
    this.addContentTypeOverride(partName, SLIDE_CONTENT_TYPE);
    const relationshipId = this.addRelationship("ppt/presentation.xml", SLIDE_TYPE, posix.relative("ppt", partName));
    const presentation = this.xml("ppt/presentation.xml");
    const list = firstChild(presentation.documentElement, NS.p, "sldIdLst");
    const ids = childElements(list, NS.p, "sldId").map((element) => Number(element.getAttribute("id")));
    const sldId = presentation.createElementNS(NS.p, "p:sldId");
    sldId.setAttribute("id", String(Math.max(255, ...ids) + 1));
    sldId.setAttributeNS(NS.r, "r:id", relationshipId);
    list.insertBefore(sldId, after.sldId.nextSibling);
    return { slide: { partName, document: this.xml(partName), sldId }, sharedParts };
  }

  /**
   * Moves a slide in the presentation order.
   *
   * @param slide - Slide to move, from slides() (object)
   * @param after - Slide it should follow, or null for the first place (object | null)
   */
  moveSlide(slide, after) {
    const list = slide.sldId.parentNode;
    const reference = after ? after.sldId.nextSibling : list.firstChild;
    if (reference === slide.sldId) return;
    list.insertBefore(slide.sldId, reference);
  }

  /** Removes a slide, its relationships part and its speaker notes. */
  removeSlide(slide) {
    const presentation = this.xml("ppt/presentation.xml");
    const relationshipId = slide.sldId.getAttributeNS(NS.r, "id");
    slide.sldId.parentNode.removeChild(slide.sldId);
    const relationship = this.relationships("ppt/presentation.xml").find((candidate) => candidate.id === relationshipId);
    relationship?.element.parentNode.removeChild(relationship.element);
    const notes = this.relationships(slide.partName).find((candidate) => candidate.type === NOTES_TYPE);
    for (const partName of [slide.partName, notes?.target].filter(Boolean)) {
      for (const name of [partName, relationshipsPartName(partName)]) {
        this.zip.remove(name);
        this.documents.delete(name);
      }
      this.removeContentTypeOverride(partName);
    }
    return presentation;
  }

  /** The package as .pptx bytes, with every parsed part written back. */
  toBuffer() {
    for (const [partName, document] of this.documents) {
      if (this.zip.file(partName)) this.zip.file(partName, serializeXml(document));
    }
    return this.zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
  }

  nextSlidePartName() {
    let highest = 0;
    for (const name of Object.keys(this.zip.files)) {
      const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return `ppt/slides/slide${highest + 1}.xml`;
  }

  addRelationship(partName, type, target) {
    const relsName = relationshipsPartName(partName);
    const rels = this.xml(relsName);
    const ids = childElements(rels.documentElement, NS.rel, "Relationship").map((element) => element.getAttribute("Id"));
    let number = ids.length + 1;
    while (ids.includes(`rId${number}`)) number += 1;
    const element = rels.createElementNS(NS.rel, "Relationship");
    element.setAttribute("Id", `rId${number}`);
    element.setAttribute("Type", type);
    element.setAttribute("Target", target);
    rels.documentElement.appendChild(element);
    return `rId${number}`;
  }

  addContentTypeOverride(partName, contentType) {
    const types = this.xml("[Content_Types].xml");
    const element = types.createElementNS(NS.ct, "Override");
    element.setAttribute("PartName", `/${partName}`);
    element.setAttribute("ContentType", contentType);
    types.documentElement.appendChild(element);
  }

  removeContentTypeOverride(partName) {
    const types = this.xml("[Content_Types].xml");
    for (const element of childElements(types.documentElement, NS.ct, "Override")) {
      if (element.getAttribute("PartName") === `/${partName}`) element.parentNode.removeChild(element);
    }
  }
}

/** `ppt/slides/slide1.xml` -> `ppt/slides/_rels/slide1.xml.rels`. */
export function relationshipsPartName(partName) {
  return posix.join(posix.dirname(partName), "_rels", `${posix.basename(partName)}.rels`);
}

function resolveTarget(partName, target) {
  if (target.startsWith("/")) return target.slice(1);
  return posix.normalize(posix.join(posix.dirname(partName), target));
}
