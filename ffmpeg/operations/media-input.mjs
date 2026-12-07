/**
 * Opens a media input for an operation that decodes it: allowlist, ffprobe
 * with the strict demuxer list, and the decoded-size limits.
 *
 * A small file can declare a huge picture (a 30000x30000 frame decodes to
 * gigabytes) or hours of content, so before ffmpeg decodes anything every
 * video stream's width x height must be within FFMPEG_MAX_INPUT_PIXELS, and
 * for agent tool calls the duration within FFMPEG_MAX_INPUT_SECONDS. ffmpeg
 * also gets `-max_pixels` per input as a second line (see client.mjs).
 */
import { invalidInput } from "../lib/errors.mjs";
import { summarizeProbe } from "./probe.mjs";
import { resolveMediaInput } from "./parameters.mjs";

/**
 * Checks a probe summary against the decoded-size limits.
 *
 * @param summary - From summarizeProbe (object)
 * @param limits - `{maxPixels, maxToolInputSeconds, source, label}` (object)
 * @throws PluginError kind `invalid_input` - When a stream is too large or a tool's input too long
 */
export function assertWithinMediaLimits(summary, { maxPixels, maxToolInputSeconds, source, label }) {
  for (const stream of summary.streams.filter((candidate) => candidate.type === "video")) {
    if ((stream.width ?? 0) * (stream.height ?? 0) > maxPixels) {
      throw invalidInput(`${label} has a ${stream.width}x${stream.height} video stream, over the ${maxPixels}-pixel limit (FFMPEG_MAX_INPUT_PIXELS)`);
    }
  }
  if (source !== "node" && (summary.duration_seconds ?? 0) > maxToolInputSeconds) {
    throw invalidInput(`${label} is ${summary.duration_seconds} s long, over the ${maxToolInputSeconds} s limit for agent calls (FFMPEG_MAX_INPUT_SECONDS); use a workflow node for longer media`);
  }
}

/**
 * Resolves, probes and checks one media input.
 *
 * @param client - ffmpeg client (object)
 * @param rawPath - Path argument (string)
 * @param options - `{parameterName, source, signal}` (object)
 * @returns `{realPath, summary}` (object)
 */
export async function openMediaInput(client, rawPath, { parameterName = "input", source, signal }) {
  const realPath = await resolveMediaInput(client, rawPath, parameterName);
  const summary = summarizeProbe(await client.probe(realPath, signal));
  const { maxPixels, maxToolInputSeconds } = client.settings;
  assertWithinMediaLimits(summary, { maxPixels, maxToolInputSeconds, source, label: `\`${parameterName}\`` });
  return { realPath, summary };
}

/**
 * Works out the picture size a scale filter will produce from the first video stream.
 *
 * @param summary - From summarizeProbe (object)
 * @param request - `{width, height}` target sides, either may be undefined (object)
 * @returns `{width, height}` in pixels, or null when the input has no video stream (object | null)
 */
export function estimateScaledSize(summary, { width, height }) {
  const stream = summary.streams.find((candidate) => candidate.type === "video" && candidate.width > 0 && candidate.height > 0);
  if (!stream) return null;
  if (width !== undefined && height !== undefined) return { width, height };
  if (width !== undefined) return { width, height: Math.ceil((width * stream.height) / stream.width) };
  if (height !== undefined) return { width: Math.ceil((height * stream.width) / stream.height), height };
  return { width: stream.width, height: stream.height };
}

/**
 * Refuses a scale whose output frame would be bigger than FFMPEG_MAX_INPUT_PIXELS. A thin 16x7680 input is within the
 * input limit, but `width=1280` would turn it into a 1280x614400 frame (hundreds of megapixels) in the filter graph.
 *
 * @param client - ffmpeg client (object)
 * @param summary - From summarizeProbe (object)
 * @param request - `{width, height}` target sides (object)
 * @throws PluginError kind `invalid_input` - When the output frame would be too big
 */
export function assertScaledSizeAllowed(client, summary, request) {
  const size = estimateScaledSize(summary, request);
  if (size && size.width * size.height > client.settings.maxPixels) {
    throw invalidInput(`The result would be ${size.width}x${size.height} pixels per frame, over the ${client.settings.maxPixels}-pixel limit (FFMPEG_MAX_INPUT_PIXELS); choose a smaller size`);
  }
}
