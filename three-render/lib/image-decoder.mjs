/**
 * Decodes a picture to RGBA pixels with ffmpeg (no image library to ship): ffprobe reads the size, ffmpeg scales it
 * down to at most MAX_EDGE pixels on its longer side and writes raw RGBA, flipped so row 0 is the bottom as WebGL
 * wants it. The path is one the plugin already resolved inside the input folders; ffmpeg gets the same protocol and
 * demuxer whitelists as the ffmpeg plugin.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export const MAX_EDGE = 1024;
const TOOL_TIMEOUT_MS = 30000;
/** Largest picture accepted (8192 x 8192); ffmpeg aligns sizes up when it decodes, so its own cap needs the same room. */
export const MAX_SOURCE_PIXELS = 8192 * 8192;
const INPUT_ARGUMENTS = ["-protocol_whitelist", "file", "-format_whitelist", "image2,png_pipe,jpeg_pipe,webp_pipe"];

/**
 * @param imagePath - Absolute path of a PNG, JPEG or WebP (string)
 * @param programs - `{ffmpegCommand, ffprobeCommand}` (object)
 * @returns `{width, height, data}` with `data` a Uint8Array of width*height*4 (object)
 * @throws Error - When the picture cannot be read
 */
export async function decodeImage(imagePath, { ffmpegCommand, ffprobeCommand }) {
  const probe = await run(ffprobeCommand, [
    "-v", "error", ...INPUT_ARGUMENTS, "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", `file:${imagePath}`,
  ], { timeout: TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  const { width: sourceWidth, height: sourceHeight } = JSON.parse(probe.stdout).streams?.[0] ?? {};
  if (!Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight) || sourceWidth < 1 || sourceHeight < 1) throw new Error("the picture has no readable size");
  if (sourceWidth * sourceHeight > MAX_SOURCE_PIXELS) throw new Error(`the picture is ${sourceWidth}x${sourceHeight}; at most ${MAX_SOURCE_PIXELS} pixels are accepted`);
  const shrink = Math.min(1, MAX_EDGE / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * shrink));
  const height = Math.max(1, Math.round(sourceHeight * shrink));
  const decoded = await run(ffmpegCommand, [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-max_pixels", String(MAX_SOURCE_PIXELS), ...INPUT_ARGUMENTS, "-i", `file:${imagePath}`,
    "-vf", `scale=${width}:${height}:flags=lanczos,format=rgba,vflip`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-",
  ], { timeout: TOOL_TIMEOUT_MS, maxBuffer: width * height * 4 + 1024, encoding: "buffer" });
  if (decoded.stdout.length !== width * height * 4) throw new Error("the picture decoded to an unexpected size");
  return { width, height, data: new Uint8Array(decoded.stdout.buffer, decoded.stdout.byteOffset, decoded.stdout.length) };
}
