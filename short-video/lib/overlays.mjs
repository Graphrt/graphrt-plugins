/**
 * Overlay clips: finished video with an alpha channel (a `three-render` webm or mov, or any other) laid over the
 * background and under the captions, at a moment of the script. They come from configuration (a niche's `overlays`,
 * or the `overlays` argument of render_video), never from code, and the plugin only reads the clip files: making
 * them is another plugin's job, which keeps the two plugins independent (a workflow passes the file between them).
 *
 * An overlay is `{clip, at, position, scale}`, or, in a niche, `{scene, format, at, position, scale}`:
 *   clip      file name or path of a `.mov` or `.webm` in SHORT_VIDEO_INPUT_DIRS (or the output folder), or the `sequence.json`
 *             of a PNG sequence folder (`<folder>/sequence.json`, as three-render's `png_sequence` writes it)
 *   scene     instead of a clip: a three-render scene (template, params, colours, size) whose text may use the video's own
 *             words as `{title}`, `{hook}`, `{scene.1.headline}`, `{niche.name}`... (see overlay-plan.mjs). The plugin does not
 *             render it: `plan_overlays` fills it in per video and a workflow renders it with three-render, then gives
 *             render_video the finished clip
 *   at        when it starts: seconds from the start, or `hook`, `scene-1`, `scene-2`..., `cta`, `outro` (the last 1.2 s) (default `hook`)
 *   position  `full` (the clip covers the 1080x1920 frame), or `top`, `center`, `bottom` for a smaller clip (default `full`)
 *   scale     width as a fraction of the frame, 0.1 to 1, for the smaller positions (default 0.8; `full` ignores it)
 */
import { invalidInput } from "./errors.mjs";

/** `json` is for a PNG sequence's `sequence.json` only (see overlay-sequence.mjs); any other .json is refused. */
export const OVERLAY_EXTENSIONS = Object.freeze(["mov", "webm", "json"]);
export const OVERLAY_POSITIONS = Object.freeze(["full", "top", "center", "bottom"]);
export const MAX_OVERLAYS = 4;
/** A video is at most 60 s (niche.mjs MAX_SECONDS); not imported, because niche.mjs imports this file. */
const MAX_SECONDS = 60;
/** The room after the last word (video.mjs OUTRO_SECONDS) where the end card settles: `outro` starts there. */
const OUTRO_SECONDS = 1.2;
const MOMENT = /^(hook|cta|outro|scene-[1-9][0-9]?)$/;
const KNOWN_KEYS = ["clip", "scene", "format", "at", "position", "scale"];
const SCENE_KEYS = ["template", "params", "colors", "duration", "fps", "width", "height", "background"];
export const GENERATED_FORMATS = Object.freeze(["webm", "mov", "png_sequence"]);

/**
 * Checks a list of overlays and fills in the defaults.
 *
 * @param raw - The list (unknown)
 * @param where - Name for messages, e.g. "overlays" or "fakta-unik.json: `overlays`" (string)
 * @param options - `{clipsOnly}`: refuse scene entries, as in a call's argument (object, optional)
 * @returns `[{clip, at, position, scale}]` (object[])
 * @throws PluginError kind `invalid_input` - Naming the first fault
 */
export function normaliseOverlays(raw, where = "overlays", { clipsOnly = false } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_OVERLAYS) throw invalidInput(`${where} must be a list of at most ${MAX_OVERLAYS} overlays`);
  return raw.map((entry, index) => {
    const name = `${where}[${index}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw invalidInput(`${name} must be an object`);
    for (const key of Object.keys(entry)) if (!KNOWN_KEYS.includes(key)) throw invalidInput(`${name}: unknown field \`${key}\` (use ${KNOWN_KEYS.join(", ")})`);
    const hasClip = entry.clip !== undefined;
    const hasScene = entry.scene !== undefined;
    if (clipsOnly && hasScene) throw invalidInput(`${name}.scene is only for a niche: draw the scene with three-render.render_scene and pass the clip as \`clip\`, or give the results as \`drawn\``);
    if (hasClip === hasScene) throw invalidInput(`${name} needs exactly one of clip (a finished file) or scene (rendered per video)`);
    if (hasClip && (typeof entry.clip !== "string" || entry.clip.trim() === "" || entry.clip.length > 512)) throw invalidInput(`${name}.clip must be the name of a .mov or .webm file, or <folder>/sequence.json`);
    if (hasClip && entry.format !== undefined) throw invalidInput(`${name}.format only applies to a scene`);
    if (hasScene) checkScene(entry.scene, `${name}.scene`);
    if (entry.format !== undefined && !GENERATED_FORMATS.includes(entry.format)) throw invalidInput(`${name}.format must be one of ${GENERATED_FORMATS.join(", ")}`);
    const at = entry.at ?? "hook";
    const numericAt = typeof at === "string" && /^\d+(\.\d+)?$/.test(at) ? Number(at) : at;
    if (!(typeof numericAt === "number" && Number.isFinite(numericAt) && numericAt >= 0 && numericAt < MAX_SECONDS) && !(typeof numericAt === "string" && MOMENT.test(numericAt))) {
      throw invalidInput(`${name}.at must be seconds from 0 to ${MAX_SECONDS} or one of hook, scene-1, scene-2, ..., cta, outro`);
    }
    const position = entry.position ?? "full";
    if (!OVERLAY_POSITIONS.includes(position)) throw invalidInput(`${name}.position must be one of ${OVERLAY_POSITIONS.join(", ")}`);
    const scale = typeof entry.scale === "string" && entry.scale.trim() !== "" ? Number(entry.scale) : (entry.scale ?? 0.8);
    if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 0.1 || scale > 1) throw invalidInput(`${name}.scale must be a number from 0.1 to 1`);
    const placement = { at: numericAt, position, scale };
    return hasClip ? { clip: entry.clip.trim(), ...placement } : { scene: entry.scene, format: entry.format ?? "webm", ...placement };
  });
}

/**
 * Turns an overlay's `at` into seconds from the script's parts (hook, scenes, call to action).
 *
 * @param at - Seconds or a moment name (number | string)
 * @param parts - `[{start, end}]` in script order: hook, each scene, then the call to action when there is one (object[])
 * @param sceneCount - How many of the parts are scenes (number)
 * @param hasCallToAction - Whether the last part is a call to action (boolean)
 * @param totalSeconds - Length of the video (number)
 * @returns Start in seconds (number)
 * @throws PluginError kind `invalid_input` - When the moment does not exist in this script or lies past the end
 */
export function resolveOverlayStart(at, { parts, sceneCount, hasCallToAction, totalSeconds }) {
  let start;
  if (typeof at === "number") start = at;
  else if (at === "hook") start = parts[0].start;
  else if (at === "outro") start = totalSeconds - OUTRO_SECONDS;
  else if (at === "cta") {
    if (!hasCallToAction) throw invalidInput("an overlay is set for `cta`, but the script has no call to action");
    start = parts[parts.length - 1].start;
  } else {
    const sceneNumber = Number(at.slice("scene-".length));
    if (sceneNumber > sceneCount) throw invalidInput(`an overlay is set for \`${at}\`, but the script has ${sceneCount} scene${sceneCount === 1 ? "" : "s"}`);
    start = parts[sceneNumber].start;
  }
  if (start >= totalSeconds - 0.2) throw invalidInput(`an overlay starts at ${start.toFixed(1)} s, but the video is ${totalSeconds.toFixed(1)} s long`);
  return Math.max(0, start);
}

function checkScene(scene, where) {
  if (scene === null || typeof scene !== "object" || Array.isArray(scene)) throw invalidInput(`${where} must be an object`);
  for (const key of Object.keys(scene)) if (!SCENE_KEYS.includes(key)) throw invalidInput(`${where}: unknown field \`${key}\` (use ${SCENE_KEYS.join(", ")})`);
  if (typeof scene.template !== "string" || scene.template === "") throw invalidInput(`${where}.template must be the id of a three-render template`);
  for (const key of ["params", "colors"]) {
    if (scene[key] !== undefined && (scene[key] === null || typeof scene[key] !== "object" || Array.isArray(scene[key]))) throw invalidInput(`${where}.${key} must be an object`);
  }
}
