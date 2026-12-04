/**
 * The render worker: one child process per render, so a cancel or a timeout is one SIGKILL and a crash in the native
 * GL addon cannot take the plugin down.
 *
 *   node render-worker.mjs <job.json>
 *
 * The job (written by render.mjs into a private temp folder) holds the resolved scene, the picture paths, the output
 * path and format, the program paths and the display to draw on. The worker draws each frame at its own time
 * (`frame / fps`, never the clock: the same job gives the same frames), reads the pixels back, and pipes them to ffmpeg,
 * which writes the file. On success it prints one JSON line (frames, timings) to stdout.
 *
 * Exit codes: 0 done, 2 the machine lacks something (native GL addon, no display), 1 any other failure. The message
 * goes to stderr.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { buildEncodeArguments, FORMATS } from "./encoders.mjs";
import { createFrameConverter } from "./frame-pixels.mjs";
import { decodeImage } from "./image-decoder.mjs";
import { buildThreeScene } from "./scene-builder.mjs";
import { EXIT_SETUP_CODE } from "./worker-protocol.mjs";


const FONT_SPECIFIER = "three/examples/fonts/helvetiker_bold.typeface.json";

class SetupError extends Error {}

async function main() {
  const job = JSON.parse(await readFile(process.argv[2], "utf8"));
  const startedAt = performance.now();
  // Software Mesa on the (virtual) display: the same pixels on a laptop with a GPU and on a server without one.
  process.env.LIBGL_ALWAYS_SOFTWARE = "1";
  process.env.__GLX_VENDOR_LIBRARY_NAME = "mesa";
  if (job.display) process.env.DISPLAY = job.display;
  const { context, THREE, TextGeometry, Font, fontData } = await loadRenderer(job);
  const images = new Map();
  for (const imagePath of job.scene.images) images.set(imagePath, await decodeImage(imagePath, job.programs));
  const built = buildThreeScene({ THREE, TextGeometry, Font, fontData, images }, job.scene);
  const renderer = createRenderer(THREE, context, job);
  const frameTimes = job.times;
  const converter = createFrameConverter({ width: job.scene.width, height: job.scene.height, supersample: job.supersample, straightAlpha: FORMATS[job.format].alpha });
  const encoder = startEncoder(job);
  const rendered = new Uint8Array(job.scene.width * job.supersample * job.scene.height * job.supersample * 4);
  const timings = { poseAndDrawMs: 0, readbackMs: 0, encodeWaitMs: 0 };
  try {
    for (const seconds of frameTimes) {
      const drawStart = performance.now();
      built.pose(seconds);
      renderer.render(built.scene, built.camera);
      const readStart = performance.now();
      context.readPixels(0, 0, job.scene.width * job.supersample, job.scene.height * job.supersample, context.RGBA, context.UNSIGNED_BYTE, rendered);
      const convertStart = performance.now();
      const frame = Buffer.allocUnsafe(job.scene.width * job.scene.height * 4);
      converter(rendered, frame);
      const writeStart = performance.now();
      if (!encoder.process.stdin.write(frame)) await once(encoder.process.stdin, "drain");
      timings.poseAndDrawMs += readStart - drawStart;
      timings.readbackMs += writeStart - readStart;
      timings.encodeWaitMs += performance.now() - writeStart;
    }
    encoder.process.stdin.end();
    await encoder.finished;
  } catch (frameError) {
    encoder.process.kill("SIGKILL");
    throw frameError;
  }
  const totalMs = performance.now() - startedAt;
  process.stdout.write(`${JSON.stringify({ frames: frameTimes.length, total_ms: Math.round(totalMs), ...roundAll(timings), gl_version: context.getParameter(context.VERSION) })}\n`);
}

function roundAll(timings) {
  return Object.fromEntries(Object.entries(timings).map(([name, value]) => [name, Math.round(value)]));
}

async function loadRenderer(job) {
  let createContext;
  try {
    createContext = (await import("gl")).default;
  } catch (importError) {
    throw new SetupError(`the native GL addon (npm package "gl") is not installed for this platform: ${importError.message}. Run \`npm ci\` in the plugin folder.`);
  }
  const width = job.scene.width * job.supersample;
  const height = job.scene.height * job.supersample;
  const context = createContext(width, height, { preserveDrawingBuffer: true, alpha: true, antialias: false, stencil: false });
  if (!context) {
    throw new SetupError(`could not create an OpenGL context of ${width}x${height} (display ${process.env.DISPLAY ?? "unset"}). On Linux the plugin starts Xvfb for this; install it (apt install xvfb) or set THREE_RENDER_XVFB_BINARY.`);
  }
  const THREE = await import("three");
  const { TextGeometry } = await import("three/examples/jsm/geometries/TextGeometry.js");
  const { Font } = await import("three/examples/jsm/loaders/FontLoader.js");
  const fontPath = new URL(import.meta.resolve(FONT_SPECIFIER));
  return { context, THREE, TextGeometry, Font, fontData: JSON.parse(await readFile(fontPath, "utf8")) };
}

function createRenderer(THREE, context, job) {
  // three.js wants a canvas-like object; headless-gl has none, so this one only answers the few things it asks.
  const width = job.scene.width * job.supersample;
  const height = job.scene.height * job.supersample;
  const canvas = { width, height, style: {}, addEventListener() {}, removeEventListener() {}, getContext: () => context };
  const renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  if (job.scene.background === "transparent") renderer.setClearColor(0x000000, 0);
  return renderer;
}

function startEncoder(job) {
  const args = buildEncodeArguments({ format: job.format, width: job.scene.width, height: job.scene.height, fps: job.scene.fps, outputPath: job.outputPath });
  const encoder = spawn(job.programs.ffmpegCommand, args, { shell: false, stdio: ["pipe", "ignore", "pipe"] });
  let stderrText = "";
  encoder.stderr.on("data", (chunk) => { stderrText = `${stderrText}${chunk}`.slice(-4000); });
  const finished = new Promise((resolvePromise, rejectPromise) => {
    encoder.once("error", (spawnError) => rejectPromise(spawnError.code === "ENOENT" ? new SetupError(`ffmpeg could not be started (${job.programs.ffmpegCommand}); install ffmpeg or set THREE_RENDER_FFMPEG_BINARY`) : spawnError));
    encoder.once("close", (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(`ffmpeg failed (exit ${code}): ${stderrText.trim()}`))));
  });
  // A write after ffmpeg died would emit EPIPE here; the failure itself is reported by `finished`.
  encoder.stdin.on("error", () => {});
  finished.catch(() => {});
  return { process: encoder, finished };
}

try {
  await main();
} catch (workerError) {
  process.stderr.write(`${workerError.message}\n`);
  process.exit(workerError instanceof SetupError ? EXIT_SETUP_CODE : 1);
}
