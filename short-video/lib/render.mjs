/**
 * The ffmpeg runs of one video: speeding up a voice that is a little too long, the render itself (animated gradient,
 * motion layer and captions from the ASS document, voice levelled to -14 LUFS, optional music under it) to H.264 +
 * AAC 1080x1920 at 30 fps, and the cover image.
 *
 * ffmpeg always runs with an argument array (never a shell), a timeout and SIGKILL on cancel (process-runner.mjs);
 * every file it reads is one the plugin wrote into a private temp directory, or an allowlisted input.
 */
import { fileURLToPath } from "node:url";
import { HEIGHT, WIDTH } from "./motion.mjs";
import { invalidInput, operationFailed, setupRequired } from "./errors.mjs";

export const FRAME_RATE = 30;
export const FONT_DIRECTORY = fileURLToPath(new URL("../fonts/", import.meta.url));
export const FFMPEG_SETUP_HINT = "Install ffmpeg with libass and libx264 (e.g. `brew install ffmpeg`, `apt install ffmpeg`, `winget install Gyan.FFmpeg`), or set SHORT_VIDEO_FFMPEG_BINARY to its absolute path.";
const MAX_STDOUT_BYTES = 65536;

/**
 * Global options of every ffmpeg run.
 *
 * @returns Arguments (string[])
 */
export function globalArguments() {
  return ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error"];
}

/**
 * Arguments that speed a WAV up by `factor` without changing its pitch.
 *
 * @param inputPath - Voice WAV (string)
 * @param outputPath - New WAV (string)
 * @param factor - 1 to 1.25 (number)
 * @returns Arguments (string[])
 */
export function buildTempoArguments(inputPath, outputPath, factor) {
  return [...globalArguments(), "-i", `file:${inputPath}`, "-filter:a", `atempo=${factor.toFixed(4)}`, "-c:a", "pcm_s16le", "-y", `file:${outputPath}`];
}

/**
 * The gradient source for the background: the niche's palette, moving slowly.
 *
 * @param visual - The niche's `visual` (object)
 * @param seconds - Length (number)
 * @param seed - Seed for the gradient's start (integer)
 * @returns lavfi source text (string)
 */
export function buildBackgroundSource(visual, seconds, seed) {
  const colours = visual.palette.map((hex, index) => `c${index}=0x${hex.slice(1)}`).join(":");
  return `gradients=s=${WIDTH}x${HEIGHT}:r=${FRAME_RATE}:d=${seconds.toFixed(2)}:${colours}:nb_colors=${visual.palette.length}:type=${visual.background}:speed=0.012:seed=${seed}`;
}

/**
 * Arguments for the render.
 *
 * @param request - `{visual, seconds, seed, voicePath, assPath, musicPath, outputPath, threads, platform}` (object)
 * @returns Arguments (string[])
 */
export function buildRenderArguments({ visual, seconds, seed, voicePath, assPath, musicPath, outputPath, threads = 4, platform = process.platform }) {
  const assFilter = `ass=filename=${escapeFilterPath(assPath, platform)}:fontsdir=${escapeFilterPath(FONT_DIRECTORY, platform)}`;
  const voiceChain = "[1:a]aresample=48000,loudnorm=I=-14:TP=-1.5:LRA=11,apad";
  const audioGraph = musicPath
    ? `${voiceChain}[voice];[2:a]aresample=48000,volume=0.12,afade=t=out:st=${Math.max(0, seconds - 1.5).toFixed(2)}:d=1.5[music];[voice][music]amix=inputs=2:duration=first:normalize=0[a]`
    : `${voiceChain}[a]`;
  const filterGraph = `[0:v]vignette=angle=PI/5,${assFilter},format=yuv420p[v];${audioGraph}`;
  return [
    ...globalArguments(),
    "-f", "lavfi", "-i", buildBackgroundSource(visual, seconds, seed),
    "-i", `file:${voicePath}`,
    ...(musicPath ? ["-stream_loop", "-1", "-i", `file:${musicPath}`] : []),
    "-filter_complex", filterGraph,
    "-map", "[v]", "-map", "[a]",
    "-t", seconds.toFixed(2),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high", "-level:v", "4.1", "-pix_fmt", "yuv420p",
    "-r", String(FRAME_RATE), "-g", String(FRAME_RATE * 2), "-threads", String(threads),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-f", "mp4", "-n", `file:${outputPath}`,
  ];
}

/**
 * Arguments that save one frame of the video as a JPEG cover.
 *
 * @param videoPath - Rendered video (string)
 * @param outputPath - New JPEG (string)
 * @param atSeconds - Frame time (number)
 * @returns Arguments (string[])
 */
export function buildCoverArguments(videoPath, outputPath, atSeconds) {
  return [...globalArguments(), "-ss", atSeconds.toFixed(2), "-i", `file:${videoPath}`, "-frames:v", "1", "-q:v", "3", "-f", "image2", "-n", `file:${outputPath}`];
}

/**
 * Runs ffmpeg once and turns a failure into a PluginError.
 *
 * @param runProcess - From createProcessRunner (function)
 * @param request - `{command, args, timeoutMs, signal, redactPaths}` (object)
 * @returns Promise that resolves when ffmpeg succeeded
 */
export async function runFfmpeg(runProcess, { command, args, timeoutMs, signal, redactPaths = (text) => text }) {
  const result = await runProcess({ command, args, timeoutMs, signal, maxStdoutBytes: MAX_STDOUT_BYTES, displayName: "ffmpeg", setupHint: FFMPEG_SETUP_HINT });
  if (result.exitCode === 0) return;
  const stderr = String(result.stderr ?? "");
  const detail = redactPaths(stderr.split("\n").map((line) => line.trim()).filter(Boolean).slice(-4).join(" | ")).slice(-600);
  if (/No such filter: '(ass|gradients|loudnorm)'|Unknown encoder 'libx264'|Encoder not found/i.test(stderr)) {
    throw setupRequired(`This ffmpeg lacks what the video needs (libass, libx264, the gradients source): ${detail}. ${FFMPEG_SETUP_HINT}`);
  }
  if (/Invalid data found|could not find codec|does not contain any stream/i.test(stderr)) throw invalidInput(`ffmpeg could not read an input: ${detail}`);
  throw operationFailed(`ffmpeg failed: ${detail || `exit code ${result.exitCode}`}`);
}

/**
 * Escapes a file path for a filter option inside `-filter_complex` (same rules as the ffmpeg plugin: once for the
 * option parser, once for the graph parser; Windows paths with `/`).
 *
 * @param filePath - Absolute path (string)
 * @param platform - `process.platform` (string, optional)
 * @returns Escaped path (string)
 * @throws PluginError kind `setup_required` - When the path has a control character
 */
export function escapeFilterPath(filePath, platform = process.platform) {
  if (/[\u0000-\u001f\u007f]/.test(filePath)) {
    throw setupRequired(`The path ${JSON.stringify(filePath)} contains control characters, which an ffmpeg filter cannot take; set ${platform === "win32" ? "TEMP" : "TMPDIR"} to a plain path`);
  }
  const portablePath = platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
  const optionValue = portablePath.replace(/[\\':]/g, "\\$&");
  return optionValue.replace(/[\\'[\],;]/g, "\\$&");
}
