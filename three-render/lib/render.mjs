/**
 * One render, from a resolved scene to a finished file: resolves the pictures inside the input folders, writes the
 * job file, starts a private display on Linux, runs the render worker (a child process with a timeout and SIGKILL on
 * cancel) and publishes the staged output under a generated name. See render-worker.mjs for the drawing itself.
 */
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOutputFileName, describeOutputFile } from "./file-access.mjs";
import { FORMATS } from "./encoders.mjs";
import { invalidInput, operationFailed, setupRequired } from "./errors.mjs";
import { EXIT_SETUP_CODE } from "./worker-protocol.mjs";
import { startVirtualDisplay } from "./virtual-display.mjs";

const WORKER_PATH = fileURLToPath(new URL("./render-worker.mjs", import.meta.url));
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp"];
const MAX_WORKER_STDOUT_BYTES = 65536;
/** A PNG sequence is written frame by frame before its size can be checked, so it is capped up front (1080x1920 for 30 s at 30 fps fits). */
export const MAX_SEQUENCE_FRAMES = 900;
const MAX_SEQUENCE_PIXELS = 2_000_000_000;
export const WORKER_SETUP_HINT = "In the plugin folder run `npm ci` (from a checkout) or `npm run setup` (from an installed plugin: it downloads the prebuilt binary of the `gl` package), and install Xvfb and ffmpeg.";
export const LINUX_ONLY_MESSAGE = "three-render renders on Linux only for now (it needs Xvfb and a Linux build of the `gl` addon); list_templates works everywhere, but render_scene and render_preview do not. Use a Linux machine or a container.";

/**
 * Checks a request against its format: transparency needs a format with an alpha channel, 4:2:0 needs even sizes.
 *
 * @param resolved - From resolveScene (object)
 * @param format - Key of FORMATS (string)
 * @throws PluginError kind `invalid_input` - When the format cannot hold the scene
 */
export function assertFormatFits(resolved, format) {
  const encoder = FORMATS[format];
  if (resolved.background === "transparent" && !encoder.alpha) throw invalidInput(`a transparent background needs a format with alpha (webm, mov or png), not ${format}`);
  if (encoder.evenSize && (resolved.width % 2 !== 0 || resolved.height % 2 !== 0)) throw invalidInput(`${format} needs an even width and height, got ${resolved.width}x${resolved.height}`);
  if (encoder.sequence && resolved.frames > MAX_SEQUENCE_FRAMES) throw invalidInput(`a PNG sequence holds at most ${MAX_SEQUENCE_FRAMES} frames, this scene has ${resolved.frames}; lower the duration or the fps`);
  if (encoder.sequence && resolved.frames * resolved.width * resolved.height > MAX_SEQUENCE_PIXELS) throw invalidInput(`a PNG sequence of ${resolved.frames} frames at ${resolved.width}x${resolved.height} would write too much to disk; lower the size, the duration or the fps`);
}

/**
 * Renders frames to a new file in the output folder.
 *
 * @param client - `{settings, fileAccess, runProcess, startDisplay}` (object)
 * @param request - `{scene, format, times, supersample, nameHint, signal}`: `scene` from resolveScene, `times` the second of each frame (object)
 * @returns `{file: {path, file_name, size_bytes}, worker: {...timings}}` (object)
 * @throws PluginError - setup_required (not Linux, or the renderer is not set up), timeout, cancelled or plugin_error
 */
export async function renderToFile(client, { scene, format, times, supersample, nameHint, signal }) {
  if (client.platform !== "linux") throw setupRequired(LINUX_ONLY_MESSAGE);
  const imagePaths = await resolveImages(client, scene);
  const readyScene = { ...scene, images: Object.values(imagePaths), objects: scene.objects.map((sceneObject) => (sceneObject.image ? { ...sceneObject, image: imagePaths[sceneObject.image] } : sceneObject)) };
  const isSequence = Boolean(FORMATS[format].sequence);
  const staging = await client.fileAccess.createStagingOutput({ nameHint, extension: FORMATS[format].extension });
  const framesDirectory = join(dirname(staging.stagingPath), "frames");
  let jobDirectory = null;
  let display = null;
  try {
    if (isSequence) await mkdir(framesDirectory, { mode: 0o700 });
    jobDirectory = await mkdtemp(join(tmpdir(), "graphrt-three-render-"));
    if (client.settings.displayMode === "virtual") display = await client.startDisplay({ xvfbCommand: client.settings.xvfbCommand });
    const jobPath = join(jobDirectory, "job.json");
    const job = {
      scene: readyScene, times, supersample, format, outputPath: isSequence ? join(framesDirectory, SEQUENCE_PATTERN) : staging.stagingPath, display: display?.display ?? null,
      programs: { ffmpegCommand: client.settings.ffmpegCommand, ffprobeCommand: client.settings.ffprobeCommand },
    };
    await writeFile(jobPath, JSON.stringify(job), { mode: 0o600, flag: "wx" });
    const result = await client.runProcess({
      command: process.execPath, args: [WORKER_PATH, jobPath], timeoutMs: client.settings.timeoutMs, signal,
      maxStdoutBytes: MAX_WORKER_STDOUT_BYTES, displayName: "the render", setupHint: WORKER_SETUP_HINT,
    });
    if (result.exitCode !== 0) throw mapWorkerFailure(result, client.fileAccess.redactPaths);
    const worker = parseWorkerReport(result.stdout);
    if (isSequence) {
      const sequence = await publishSequence(client, { staging, framesDirectory, nameHint, scene, times });
      await staging.discard();
      return { file: sequence, worker };
    }
    const outputFile = await client.fileAccess.checkOutputFile(staging.stagingPath);
    if (outputFile.size_bytes === 0) throw operationFailed("the render finished but wrote an empty file; it was removed");
    return { file: describeOutputFile(await staging.publish(), outputFile.size_bytes), worker };
  } catch (renderError) {
    await staging.discard();
    throw renderError;
  } finally {
    await display?.stop();
    if (jobDirectory) await rm(jobDirectory, { recursive: true, force: true });
  }
}

export const SEQUENCE_PATTERN = "frame-%06d.png";
const MAX_FOLDER_NAME_ATTEMPTS = 5;

/**
 * Publishes a PNG sequence: the frames folder becomes a new folder in the output folder under a generated name.
 * The name is claimed with a non-recursive `mkdir` (never an existing one), the staged folder is renamed onto that empty
 * folder, so nothing is replaced and no half-written sequence is ever visible. The total size is checked against the cap.
 */
async function publishSequence(client, { staging, framesDirectory, nameHint, scene, times }) {
  const frameNames = (await readdir(framesDirectory)).filter((name) => /^frame-\d{6}\.png$/.test(name));
  if (frameNames.length !== times.length) throw operationFailed(`the render wrote ${frameNames.length} frames, expected ${times.length}; nothing was kept`);
  let totalBytes = 0;
  for (const name of frameNames) totalBytes += (await stat(join(framesDirectory, name))).size;
  const { maxOutputBytes } = client.settings.files;
  if (totalBytes >= maxOutputBytes) throw invalidInput(`the frames add up to ${totalBytes} bytes, over the ${maxOutputBytes}-byte limit (${client.settings.files.variables.maxOutputBytes}); nothing was kept`);
  await writeFile(join(framesDirectory, "sequence.json"), `${JSON.stringify({ pattern: SEQUENCE_PATTERN, start_number: 1, frames: times.length, fps: scene.fps, width: scene.width, height: scene.height, alpha: true }, null, 2)}\n`, { mode: 0o644 });
  const outputDirectory = dirname(dirname(staging.stagingPath));
  for (let attempt = 0; attempt < MAX_FOLDER_NAME_ATTEMPTS; attempt += 1) {
    const folderName = buildOutputFileName({ nameHint, extension: "seq" }, new Date(), randomBytes(4).toString("hex")).replace(/\.seq$/, "");
    const folderPath = join(outputDirectory, folderName);
    try {
      await mkdir(folderPath, { mode: 0o755 });
    } catch (makeError) {
      if (makeError?.code === "EEXIST") continue;
      throw operationFailed(`Could not create the output folder for the frames: ${makeError.message}`);
    }
    await rename(framesDirectory, folderPath);
    return { path: folderPath, file_name: folderName, size_bytes: totalBytes, frame_pattern: SEQUENCE_PATTERN, frames: times.length };
  }
  throw operationFailed("Could not find a free folder name for the frames");
}

async function resolveImages(client, scene) {
  const resolved = {};
  for (const imagePath of scene.images) {
    const file = await client.fileAccess.resolveInputFile(imagePath, { parameterName: "scene.params.image", extensions: IMAGE_EXTENSIONS });
    resolved[imagePath] = file.path;
  }
  return resolved;
}

function mapWorkerFailure(result, redactPaths) {
  const message = redactPaths(result.stderr || `the render worker exited with code ${result.exitCode}`);
  if (result.exitCode === EXIT_SETUP_CODE) return setupRequired(`${message} ${WORKER_SETUP_HINT}`);
  return operationFailed(`The render failed: ${message}`);
}

function parseWorkerReport(stdout) {
  try {
    return JSON.parse(stdout.toString("utf8").trim().split("\n").at(-1));
  } catch {
    return {};
  }
}
