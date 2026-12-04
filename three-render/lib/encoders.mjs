/** ffmpeg output settings per format. Raw RGBA frames come in on stdin; the output is written by path (`-n`). */

export const FORMATS = Object.freeze({
  mp4: {
    extension: "mp4",
    alpha: false,
    evenSize: true,
    arguments: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an"],
    description: "H.264 video, opaque background",
  },
  webm: {
    extension: "webm",
    alpha: true,
    evenSize: true,
    arguments: ["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "30", "-row-mt", "1", "-deadline", "good", "-cpu-used", "4", "-auto-alt-ref", "0", "-an"],
    description: "VP9 video with an alpha channel (ffmpeg needs `-c:v libvpx-vp9` before `-i` to read the alpha back)",
  },
  mov: {
    extension: "mov",
    alpha: true,
    evenSize: false,
    arguments: ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-vendor", "apl0", "-an"],
    description: "ProRes 4444 video with an alpha channel; large, but every ffmpeg overlays it as is",
  },
  png_sequence: {
    extension: "png",
    alpha: true,
    evenSize: false,
    sequence: true,
    arguments: ["-c:v", "png", "-compression_level", "3", "-start_number", "1", "-f", "image2"],
    description: "A folder of numbered PNG frames (frame-000001.png ...) with alpha, and a sequence.json with the frame rate",
  },
  png: {
    extension: "png",
    alpha: true,
    evenSize: false,
    arguments: ["-c:v", "png", "-frames:v", "1", "-f", "image2", "-update", "1"],
    description: "One PNG frame (render_preview)",
  },
});

/**
 * Arguments of the ffmpeg run that encodes the frames.
 *
 * @param options - `{format, width, height, fps, outputPath, ffmpegCommand}`; `format` is a key of FORMATS (object)
 * @returns Arguments after the program name (string[])
 */
export function buildEncodeArguments({ format, width, height, fps, outputPath }) {
  return [
    "-hide_banner", "-nostdin", "-nostats", "-loglevel", "error",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-framerate", String(fps), "-i", "-",
    ...FORMATS[format].arguments, "-n", `file:${outputPath}`,
  ];
}
