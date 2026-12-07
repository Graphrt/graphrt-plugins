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
 * @param request - `{visual, seconds, seed, voicePath, assPath, musicPath, overlays, outputPath, threads, platform}`;
 *   `overlays` is `[{path, start, position, scale}]` (clips with alpha, laid over the background and under the captions) (object)
 * @returns Arguments (string[])
 */
export function buildRenderArguments({ visual, seconds, seed, voicePath, assPath, musicPath, overlays = [], outputPath, threads = 4, platform = process.platform }) {
  const assFilter = `ass=filename=${escapeFilterPath(assPath, platform)}:fontsdir=${escapeFilterPath(FONT_DIRECTORY, platform)}`;
  const voiceChain = "[1:a]aresample=48000,loudnorm=I=-14:TP=-1.5:LRA=11,apad";
  const audioGraph = musicPath
    ? `${voiceChain}[voice];[2:a]aresample=48000,volume=0.12,afade=t=out:st=${Math.max(0, seconds - 1.5).toFixed(2)}:d=1.5[music];[voice][music]amix=inputs=2:duration=first:normalize=0[a]`
    : `${voiceChain}[a]`;
  const firstOverlayInput = musicPath ? 3 : 2;
  const videoGraph = overlays.length === 0
    ? `[0:v]vignette=angle=PI/5,${assFilter},format=yuv420p[v]`
    : `[0:v]vignette=angle=PI/5[layer0];${buildOverlayGraph(overlays, firstOverlayInput)};[layer${overlays.length}]${assFilter},format=yuv420p[v]`;
  const filterGraph = `${videoGraph};${audioGraph}`;
  return [
    ...globalArguments(),
    "-f", "lavfi", "-i", buildBackgroundSource(visual, seconds, seed),
    "-i", `file:${voicePath}`,
    ...(musicPath ? ["-stream_loop", "-1", ...MUSIC_INPUT_ARGUMENTS, "-i", `file:${musicPath}`] : []),
    ...overlays.flatMap((overlay) => overlayInputArguments(overlay)),
    "-filter_complex", filterGraph,
    "-map", "[v]", "-map", "[a]",
    "-t", seconds.toFixed(2),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high", "-level:v", "4.1", "-pix_fmt", "yuv420p",
    "-r", String(FRAME_RATE), "-g", String(FRAME_RATE * 2), "-threads", String(threads),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-f", "mp4", "-n", `file:${outputPath}`,
  ];
}

/** Music is an allowlisted file, but ffmpeg picks the demuxer by content: file protocol and audio containers only, so a playlist or script renamed to .mp3 cannot pull in other files. */
const MUSIC_INPUT_ARGUMENTS = ["-protocol_whitelist", "file", "-format_whitelist", "mp3,aac,wav,ogg,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm"];

/** Demuxers an overlay clip may use (a QuickTime or Matroska file); no playlists, no scripts. */
const OVERLAY_DEMUXERS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm";

/** Input options of one overlay clip: file protocol only, plain demuxers, the VP9 decoder that reads webm alpha, or a PNG sequence read by pattern. */
function overlayInputArguments({ path, sequence }) {
  if (sequence) {
    // A PNG sequence: plain files by pattern, read as images at the sequence's own frame rate.
    return ["-protocol_whitelist", "file", "-format_whitelist", "image2", "-f", "image2", "-framerate", String(sequence.fps), "-start_number", "1", "-i", `file:${sequence.path}`];
  }
  return [
    "-protocol_whitelist", "file", "-format_whitelist", OVERLAY_DEMUXERS,
    ...(path.toLowerCase().endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : []),
    "-i", `file:${path}`,
  ];
}

/**
 * The filter chains that lay each overlay over the layer below it: the clip is shifted to its start time, sized
 * (full frame, or a fraction of the width), placed, and drawn until it ends; the layer below shows after that.
 *
 * @param overlays - `[{start, position, scale}]` (object[])
 * @param firstInput - Index of the first overlay's ffmpeg input (number)
 * @returns Filter chains joined with `;`, from `[layer0]` to `[layer<n>]` (string)
 */
function buildOverlayGraph(overlays, firstInput) {
  return overlays.map(({ start, position, scale }, index) => {
    const size = position === "full" ? `${WIDTH}:${HEIGHT}` : `${Math.round((WIDTH * scale) / 2) * 2}:-2`;
    const placement = { full: "x=0:y=0", top: "x=(W-w)/2:y=H*0.06", center: "x=(W-w)/2:y=(H-h)/2", bottom: "x=(W-w)/2:y=H-h-H*0.14" }[position];
    return `[${firstInput + index}:v]format=rgba,scale=${size},setpts=PTS-STARTPTS+${start.toFixed(3)}/TB[clip${index}];[layer${index}][clip${index}]overlay=${placement}:eof_action=pass:format=auto[layer${index + 1}]`;
  }).join(";");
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
