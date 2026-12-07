/**
 * render_video: the MP4 (1080x1920, H.264 + AAC, 15-60 s) from a script, with voice, motion graphics and burned-in
 * captions, plus a cover image and a details file. The voice and the caption timing are billed; the render is local.
 */
import { basename, dirname } from "node:path";
import { invalidInput } from "../lib/errors.mjs";
import { normaliseScript } from "../lib/script.mjs";
import { produceVideo } from "../lib/video.mjs";
import { SEQUENCE_FILE_NAME, readSequence } from "../lib/overlay-sequence.mjs";
import { OVERLAY_EXTENSIONS, OVERLAY_POSITIONS, normaliseOverlays } from "../lib/overlays.mjs";
import { planOverlays } from "../lib/overlay-plan.mjs";
import { NICHE_PARAMETER } from "./niches.mjs";

const AUDIO_EXTENSIONS = ["mp3", "m4a", "aac", "wav", "ogg", "flac"];

const renderVideoOperation = {
  name: "render_video",
  title: "Make the video",
  description: "Makes the 1080x1920 MP4 from a script: voice, timed captions, motion graphics (paid, ~US$0.02/min; free with preview)",
  parameters: {
    type: "object",
    properties: {
      niche: NICHE_PARAMETER,
      script: { type: "object", description: "From generate_script" },
      music: { type: "string", description: "Music file in SHORT_VIDEO_INPUT_DIRS" },
      preview: { type: "boolean", default: false, description: "true: a silent video with evenly timed captions and no OpenAI call, free, to check the look, the overlays and the timing" },
      drawn: {
        type: "array",
        description: "The finished clips of the niche's scene overlays, in the order the niche lists them: the results of three-render.render_scene (each has `file_name`), one per scene overlay of the niche",
        items: { type: "object" },
      },
      overlays: {
        type: "array",
        maxItems: 4,
        description: "Clips with alpha laid over the background, under the captions (default: the niche's `overlays`; an empty list for none)",
        items: {
          type: "object",
          properties: {
            clip: { type: "string", description: "A .mov or .webm with alpha in SHORT_VIDEO_INPUT_DIRS or the output folder, e.g. from three-render, or <folder>/sequence.json of a three-render PNG sequence" },
            at: { type: ["string", "number"], description: "Seconds, or hook (default), scene-1, scene-2, ..., cta, outro" },
            position: { type: "string", enum: OVERLAY_POSITIONS, description: "full (default) covers the frame; top, center or bottom for a smaller clip" },
            scale: { type: "number", minimum: 0.1, maximum: 1, description: "Width as a fraction of the frame for the smaller positions (default 0.8)" },
          },
          required: ["clip"],
        },
      },
    },
    required: ["niche", "script"],
  },
  run: async ({ client, args, signal }) => {
    const niche = await client.niches.load(args.niche);
    const script = normaliseScript(args.script);
    const music = args.music ? await client.fileAccess.resolveInputFile(args.music, { parameterName: "music", extensions: AUDIO_EXTENSIONS }) : null;
    const wanted = args.overlays === undefined ? withDrawnClips(niche.overlays, args.drawn) : normaliseOverlays(args.overlays, "overlays", { clipsOnly: true });
    const overlays = [];
    for (const [index, overlay] of wanted.entries()) {
      const file = await client.fileAccess.resolveInputFile(overlay.clip, { parameterName: `overlays[${index}].clip`, extensions: OVERLAY_EXTENSIONS });
      if (file.path.toLowerCase().endsWith(".json") && basename(file.path) !== SEQUENCE_FILE_NAME) throw invalidInput(`overlays[${index}].clip: only a .mov, a .webm or a PNG sequence's ${SEQUENCE_FILE_NAME} is an overlay clip`);
      const sequence = basename(file.path) === SEQUENCE_FILE_NAME ? await readSequence(file.path, { maxTotalBytes: client.settings.files.maxInputBytes }) : null;
      overlays.push({ ...overlay, path: file.path, sequence, clipName: sequence ? basename(dirname(file.path)) : basename(file.path) });
    }
    const result = await produceVideo(client, { niche, script, musicPath: music?.path ?? null, overlays, preview: args.preview === true, signal });
    return {
      data: {
        niche: niche.id,
        path: result.video.path,
        video: result.video,
        cover: result.cover,
        details: result.details,
        duration_seconds: Math.round(result.durationSeconds * 10) / 10,
        voice_seconds: Math.round(result.voiceSeconds * 10) / 10,
        speed_factor: Math.round(result.speedFactor * 100) / 100,
        preview: args.preview === true,
        caption_lines: result.captionLines.length,
        overlays: result.overlays,
        voice: { provider: result.voice.provider, voice: result.voice.voice, model: result.voice.model },
        title: script.title,
        caption: script.caption,
        hashtags: script.hashtags,
      },
    };
  },
};

const planOverlaysOperation = {
  name: "plan_overlays",
  title: "Plan the 3D layers of a video",
  description: "Fills the video's own words (title, hook, scene headlines...) into the scenes the niche lists as overlays, and returns the scenes to render with three-render.render_scene plus the niche's ready clips; free, nothing is rendered",
  parameters: {
    type: "object",
    properties: {
      niche: NICHE_PARAMETER,
      script: { type: "object", description: "From generate_script" },
    },
    required: ["niche", "script"],
  },
  run: async ({ client, args }) => {
    const niche = await client.niches.load(args.niche);
    const script = normaliseScript(args.script);
    const { static: staticClips, clips } = planOverlays(niche.overlays, { niche, script });
    return { data: { niche: niche.id, clips, static: staticClips, total: clips.length + staticClips.length } };
  },
};

/**
 * Gives each scene overlay of a niche its drawn clip, in order, so the list holds only clips.
 *
 * @param nicheOverlays - The niche's overlays: clips and scenes (object[])
 * @param drawn - Results of three-render.render_scene, one per scene overlay (unknown)
 * @returns Overlays with `clip` only (object[])
 * @throws PluginError kind `invalid_input` - When the scenes and the drawn clips do not match
 */
function withDrawnClips(nicheOverlays, drawn) {
  const sceneCount = nicheOverlays.filter((overlay) => overlay.scene).length;
  const clips = drawn === undefined ? [] : drawn;
  if (sceneCount !== clips.length) {
    throw invalidInput(sceneCount === 0
      ? "`drawn` was given, but the niche has no scene overlays"
      : `The niche has ${sceneCount} overlay${sceneCount === 1 ? "" : "s"} that ${sceneCount === 1 ? "is a scene" : "are scenes"}, drawn per video before this call, and ${clips.length} drawn clip${clips.length === 1 ? " was" : "s were"} given: run plan_overlays, render each of its \`clips\` with three-render.render_scene, and pass the results as \`drawn\` (see the short-video README, "3D layers that follow the video's content")`);
  }
  let next = 0;
  return nicheOverlays.map((overlay) => {
    if (!overlay.scene) return overlay;
    const fileName = clips[next]?.file_name;
    next += 1;
    if (typeof fileName !== "string" || fileName === "") throw invalidInput(`drawn[${next - 1}] must be a result of three-render.render_scene (it has no \`file_name\`)`);
    const isSequence = typeof clips[next - 1].frame_pattern === "string";
    return { clip: isSequence ? `${fileName}/${SEQUENCE_FILE_NAME}` : fileName, at: overlay.at, position: overlay.position, scale: overlay.scale };
  });
}

export const videoOperations = [renderVideoOperation, planOverlaysOperation];
