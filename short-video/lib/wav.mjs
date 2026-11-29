/**
 * Just enough WAV handling for the voice track: read the format and length of a PCM WAV (also one streamed with
 * unknown chunk sizes, as OpenAI sends it), and wrap raw 16-bit PCM (ElevenLabs `pcm_*`) in a WAV header.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const UNKNOWN_SIZE = 0xffffffff;

/**
 * Reads the format of a PCM WAV and how long it plays.
 *
 * @param bytes - WAV file (Buffer)
 * @returns `{sampleRate, channels, bitsPerSample, dataOffset, dataBytes, durationSeconds}` (object)
 * @throws PluginError kind `api_error` - When the bytes are not a PCM WAV with audio
 */
export function readWavInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
    throw new PluginError("The voice is not a WAV file", { kind: "api_error" });
  }
  let offset = 12;
  let format = null;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.toString("ascii", offset, offset + 4);
    const declaredSize = bytes.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;
    if (chunkId === "fmt " && declaredSize >= 16 && bodyOffset + 16 <= bytes.length) {
      format = {
        audioFormat: bytes.readUInt16LE(bodyOffset),
        channels: bytes.readUInt16LE(bodyOffset + 2),
        sampleRate: bytes.readUInt32LE(bodyOffset + 4),
        byteRate: bytes.readUInt32LE(bodyOffset + 8),
        bitsPerSample: bytes.readUInt16LE(bodyOffset + 14),
      };
    }
    if (chunkId === "data") {
      if (!format || format.audioFormat !== 1 || format.byteRate === 0) throw new PluginError("The voice WAV is not plain PCM", { kind: "api_error" });
      // A streamed WAV says "unknown" (0xFFFFFFFF) or too much; the bytes that are really there count.
      const available = bytes.length - bodyOffset;
      const dataBytes = declaredSize === UNKNOWN_SIZE || declaredSize > available ? available : declaredSize;
      if (dataBytes <= 0) throw new PluginError("The voice WAV has no audio", { kind: "api_error" });
      return { sampleRate: format.sampleRate, channels: format.channels, bitsPerSample: format.bitsPerSample, dataOffset: bodyOffset, dataBytes, durationSeconds: dataBytes / format.byteRate };
    }
    if (declaredSize === UNKNOWN_SIZE) break;
    offset = bodyOffset + declaredSize + (declaredSize % 2);
  }
  throw new PluginError("The voice WAV has no audio data", { kind: "api_error" });
}

/**
 * Wraps signed 16-bit little-endian PCM in a WAV header.
 *
 * @param pcm - Raw samples (Buffer)
 * @param sampleRate - Samples per second, e.g. 24000 (number)
 * @param channels - Channel count (number, default 1)
 * @returns WAV file (Buffer)
 */
export function pcm16ToWav(pcm, sampleRate, channels = 1) {
  const dataBytes = pcm.length - (pcm.length % (2 * channels));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, pcm.subarray(0, dataBytes)]);
}
