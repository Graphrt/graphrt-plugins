/**
 * The operations: list the scene templates, render a scene to a video file, render one frame as a PNG to check a scene
 * before spending a full render on it. Rendering is local (no network, no paid call); it only writes new files in
 * THREE_RENDER_OUTPUT_DIR.
 */
import { buildNameHint, OUTPUT_NAME_PARAMETER } from "../lib/file-access.mjs";
import { FORMATS } from "../lib/encoders.mjs";
import { assertFormatFits, renderToFile } from "../lib/render.mjs";
import { assertRenderBudget, parseSceneArgument, resolveScene } from "../lib/scene-spec.mjs";
import { invalidInput } from "../lib/errors.mjs";

const SCENE_PARAMETER = {
  type: "object",
  description: "The scene: {template, params, colors, duration, fps, width, height, background}. `template` is an id from list_templates; params and colors are that template's; duration (s), fps and size default to the template's (9:16, 1080x1920, 30 fps); background is a #hex colour or `transparent`",
};
const SUPERSAMPLE_PARAMETER = {
  type: "integer", minimum: 1, maximum: 2, default: 1,
  description: "2 draws at twice the size and averages down: smoother edges, about four times the pixels to draw",
};
const VIDEO_FORMATS = ["mp4", "webm", "mov", "png_sequence"];

async function prepare(client, args) {
  const scene = parseSceneArgument(args.scene);
  const template = await client.templates.get(scene.template);
  const resolved = resolveScene(template, scene);
  const supersample = args.supersample ?? 1;
  assertRenderBudget(resolved, supersample);
  return { resolved, supersample, template };
}

const listTemplatesOperation = {
  name: "list_templates",
  title: "List scene templates",
  description: "Lists the 3D scene templates (text-3d, product-spin, logo-reveal and your own) with their parameters, colours and defaults; faults in a template file are listed in `problems`",
  parameters: { type: "object", properties: {} },
  run: async ({ client }) => ({ data: await client.templates.list() }),
};

const renderSceneOperation = {
  name: "render_scene",
  title: "Render a 3D scene to video",
  description: "Renders a 3D scene template (text, product spin, logo reveal) to a video file with three.js, on the CPU: mp4, or webm / mov / a PNG sequence with a transparent background to lay over another video (10 s of 1080x1920 at 30 fps takes 4 to 7 s)",
  parameters: {
    type: "object",
    properties: {
      scene: SCENE_PARAMETER,
      format: { type: "string", enum: VIDEO_FORMATS, default: "mp4", description: `mp4: ${FORMATS.mp4.description}. webm: ${FORMATS.webm.description}. mov: ${FORMATS.mov.description}. png_sequence: ${FORMATS.png_sequence.description}` },
      supersample: SUPERSAMPLE_PARAMETER,
      output_name: OUTPUT_NAME_PARAMETER,
    },
    required: ["scene"],
  },
  run: async ({ client, args, signal }) => {
    const format = args.format ?? "mp4";
    if (!VIDEO_FORMATS.includes(format)) throw invalidInput(`format must be one of ${VIDEO_FORMATS.join(", ")}`);
    const { resolved, supersample } = await prepare(client, args);
    assertFormatFits(resolved, format);
    const times = Array.from({ length: resolved.frames }, (_, frame) => frame / resolved.fps);
    const { file, worker } = await renderToFile(client, { scene: resolved, format, times, supersample, nameHint: buildNameHint(args.output_name ?? resolved.template), signal });
    return { data: { ...file, ...describeClip(resolved, format), render: worker } };
  },
};

const renderPreviewOperation = {
  name: "render_preview",
  title: "Render one frame of a 3D scene",
  description: "Renders one frame of a 3D scene at a time as a PNG (transparent backgrounds stay transparent), to check colours and layout before a full render",
  parameters: {
    type: "object",
    properties: {
      scene: SCENE_PARAMETER,
      time: { type: "number", minimum: 0, default: 1, description: "Second of the clip to draw (clamped to its length)" },
      supersample: SUPERSAMPLE_PARAMETER,
      output_name: OUTPUT_NAME_PARAMETER,
    },
    required: ["scene"],
  },
  run: async ({ client, args, signal }) => {
    const { resolved, supersample } = await prepare(client, args);
    const time = Math.min(Math.max(Number(args.time ?? 1), 0), resolved.duration);
    const { file, worker } = await renderToFile(client, { scene: resolved, format: "png", times: [time], supersample, nameHint: buildNameHint(args.output_name ?? `${resolved.template}-preview`), signal });
    return { data: { ...file, format: "png", width: resolved.width, height: resolved.height, time_seconds: time, template: resolved.template, render: worker } };
  },
};

function describeClip(resolved, format) {
  return { template: resolved.template, format, width: resolved.width, height: resolved.height, fps: resolved.fps, duration_seconds: resolved.duration, frames: resolved.frames, has_alpha: FORMATS[format].alpha && resolved.background === "transparent" };
}

export const sceneOperations = [listTemplatesOperation, renderSceneOperation, renderPreviewOperation];
