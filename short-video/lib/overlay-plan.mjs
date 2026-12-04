/**
 * Plans a video's generated overlays: takes the niche's `scene` overlays and fills the video's own words into their
 * text (`{title}`, `{hook}`, `{scene.1.headline}`, `{niche.name}`...), giving the scenes a workflow renders with
 * three-render. Pure and free: it reads a niche and a script and calls nothing.
 *
 * Placeholders, in any string of a scene's `params` or `colors`:
 *   {title} {hook} {call_to_action} {caption}                 the script's own fields
 *   {scene.N.headline} {scene.N.keyword} {scene.N.narration}   scene N of the script (1 is the first)
 *   {niche.name} {niche.handle} {niche.accent} {niche.text_color} {niche.palette.N}   the niche (palette from 1)
 * `{title:30}` cuts the text to at most 30 characters at a word boundary. A placeholder with no text in this script
 * (no call to action, no handle) is an error, never a silent blank.
 */
import { invalidInput } from "./errors.mjs";

const PLACEHOLDER = /\{([a-z_]+(?:\.[a-z0-9_]+){0,2})(?::(\d{1,3}))?\}/g;
const SCRIPT_FIELDS = ["title", "hook", "call_to_action", "caption"];
const SCENE_FIELDS = ["headline", "keyword", "narration"];
const NICHE_FIELDS = ["name", "handle", "accent", "text_color"];

/**
 * Lists the placeholders of a niche's generated overlays that are not valid, for the niche file check.
 *
 * @param value - A scene's params or colours, or any value inside them (unknown)
 * @returns The `{...}` texts that are not placeholders this plugin knows (string[])
 */
export function findUnknownPlaceholders(value) {
  const unknown = [];
  visitStrings(value, (text) => {
    for (const braces of text.match(/\{[^{}]*\}/g) ?? []) {
      const parts = new RegExp(`^${PLACEHOLDER.source}$`).exec(braces);
      if (!parts || !isKnownName(parts[1])) unknown.push(braces);
    }
  });
  return unknown;
}

function isKnownName(name) {
  const [head, second, third] = name.split(".");
  if (third === undefined && second === undefined) return SCRIPT_FIELDS.includes(head);
  if (head === "scene") return /^[1-9]\d?$/.test(second ?? "") && SCENE_FIELDS.includes(third);
  if (head === "niche") return (third === undefined && NICHE_FIELDS.includes(second)) || (second === "palette" && /^[1-4]$/.test(third ?? ""));
  return false;
}

function visitStrings(value, visit) {
  if (typeof value === "string") visit(value);
  else if (Array.isArray(value)) value.forEach((entry) => visitStrings(entry, visit));
  else if (value && typeof value === "object") Object.values(value).forEach((entry) => visitStrings(entry, visit));
}

function lookup(name, { niche, script }) {
  const [head, second, third] = name.split(".");
  if (head === "scene") return script.scenes[Number(second) - 1]?.[third];
  if (head === "niche") return second === "palette" ? niche.visual.palette[Number(third) - 1] : { name: niche.name, handle: niche.visual.handle, accent: niche.visual.accent, text_color: niche.visual.text_color }[second];
  return script[head];
}

function cutAtWord(text, limit) {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > limit * 0.5 ? cut.slice(0, lastSpace) : cut).trim();
}

function fill(value, source, where) {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (whole, name, limit) => {
      if (!isKnownName(name)) throw invalidInput(`${where}: unknown placeholder {${name}}`);
      const found = lookup(name, source);
      if (typeof found !== "string" || found.trim() === "") throw invalidInput(`${where}: {${name}} has no text for this niche and script`);
      return limit ? cutAtWord(found.trim(), Number(limit)) : found.trim();
    });
  }
  if (Array.isArray(value)) return value.map((entry, index) => fill(entry, source, `${where}[${index}]`));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry, source, `${where}.${key}`)]));
  return value;
}

/**
 * Splits a list of overlays into finished clips and scenes to render, and fills the scenes with the video's words.
 *
 * @param overlays - From normaliseOverlays: clips and scenes (object[])
 * @param source - `{niche, script}`: a normalised niche and script (object)
 * @returns `{static, clips}`: `static` are the clip entries as they are; `clips` are `{index, output_name, scene, format, at, position, scale}`
 *   with `scene` ready for three-render (transparent background unless the niche says otherwise) (object)
 * @throws PluginError kind `invalid_input` - When a placeholder is unknown or has no text
 */
export function planOverlays(overlays, source) {
  const staticOverlays = [];
  const clips = [];
  overlays.forEach((overlay, index) => {
    if (overlay.clip !== undefined) {
      staticOverlays.push(overlay);
      return;
    }
    const scene = fill(overlay.scene, source, `overlays[${index}].scene`);
    clips.push({
      index: clips.length, output_name: `${source.niche.id}-3d-${clips.length + 1}`,
      scene: { background: "transparent", ...scene }, format: overlay.format, at: overlay.at, position: overlay.position, scale: overlay.scale,
    });
  });
  return { static: staticOverlays, clips };
}
