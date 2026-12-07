/**
 * A PNG sequence as an overlay: the folder three-render's `png_sequence` format writes, `frame-000001.png ...` with a
 * `sequence.json` that says how many frames there are and at what rate. An overlay names it by that file
 * (`"clip": "my-clip-20261204-101010-ab12cd34/sequence.json"`), which is a regular file the folder allowlist can check; the
 * frames are the files next to it.
 *
 * ffmpeg reads the frames by pattern, so every frame is checked first: a regular file (a link is refused, whatever it
 * points at), one hard link, a PNG signature, inside the same folder. A sequence is at most 1800 frames at 1 to 60 fps.
 */
import { open, lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { invalidInput, notFound } from "./errors.mjs";

export const SEQUENCE_FILE_NAME = "sequence.json";
export const SEQUENCE_PATTERN = "frame-%06d.png";
const MAX_FRAMES = 1800;
const MAX_SEQUENCE_JSON_BYTES = 4096;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Reads and checks a sequence folder through its `sequence.json`.
 *
 * @param sequenceFile - Real path of the `sequence.json` (string)
 * @param options - `{maxTotalBytes}`: the frames together may not be larger (number, optional; default none)
 * @returns `{directory, pattern, path, fps, frames, width, height}`; `path` is the frame pattern's full path (object)
 * @throws PluginError kind `invalid_input` or `not_found` - When the sequence is not what three-render writes
 */
export async function readSequence(sequenceFile, { maxTotalBytes = Infinity } = {}) {
  const directory = dirname(sequenceFile);
  // The frames are named by an ffmpeg pattern, where `%` means something: a folder with one in its name cannot be read that way.
  if (directory.includes("%")) throw invalidInput("The sequence folder's path must not contain a % character");
  const details = await lstat(sequenceFile);
  if (details.size > MAX_SEQUENCE_JSON_BYTES) throw invalidInput("sequence.json is too large to be one three-render wrote");
  let document;
  try {
    document = JSON.parse(await readFile(sequenceFile, "utf8"));
  } catch {
    throw invalidInput("sequence.json is not valid JSON");
  }
  const isCount = (value, maximum) => Number.isInteger(value) && value >= 1 && value <= maximum;
  if (document?.pattern !== SEQUENCE_PATTERN || document.start_number !== 1 || !isCount(document.frames, MAX_FRAMES) || !isCount(document.fps, 60) || !isCount(document.width, 4096) || !isCount(document.height, 4096)) {
    throw invalidInput(`sequence.json must be the one three-render writes (pattern ${SEQUENCE_PATTERN}, start_number 1, frames up to ${MAX_FRAMES}, fps up to 60)`);
  }
  let totalBytes = 0;
  for (let frame = 1; frame <= document.frames; frame += 1) {
    const framePath = join(directory, SEQUENCE_PATTERN.replace("%06d", String(frame).padStart(6, "0")));
    const frameDetails = await lstat(framePath).catch(() => null);
    if (!frameDetails) throw notFound(`The sequence is missing frame ${frame} of ${document.frames}`);
    if (!frameDetails.isFile() || frameDetails.nlink > 1) throw invalidInput(`Frame ${frame} of the sequence must be a plain file (no links)`);
    totalBytes += frameDetails.size;
    if (totalBytes > maxTotalBytes) throw invalidInput(`The sequence's frames add up to more than ${maxTotalBytes} bytes (SHORT_VIDEO_MAX_INPUT_BYTES)`);
    const handle = await open(framePath, "r");
    try {
      const head = Buffer.alloc(PNG_SIGNATURE.length);
      await handle.read(head, 0, head.length, 0);
      if (!head.equals(PNG_SIGNATURE)) throw invalidInput(`Frame ${frame} of the sequence is not a PNG`);
    } finally {
      await handle.close();
    }
  }
  return { directory, pattern: SEQUENCE_PATTERN, path: join(directory, SEQUENCE_PATTERN), fps: document.fps, frames: document.frames, width: document.width, height: document.height };
}
