/**
 * Pixels between the GPU-less renderer and ffmpeg: turns what `readPixels` returns (bottom row first, RGBA,
 * colour already multiplied by alpha, possibly drawn at `supersample` times the size) into the frame ffmpeg takes
 * (top row first, RGBA, `supersample`-fold averaged down, straight alpha when the format has an alpha channel).
 */

/**
 * Creates the converter for one render.
 *
 * @param options - `{width, height, supersample, straightAlpha}`: output size, 1 or 2, and whether to undo the premultiplied alpha (object)
 * @returns `(rendered, output) => void` filling `output` (Buffer of width*height*4) from `rendered` (Uint8Array of (width*ss)*(height*ss)*4) (function)
 */
export function createFrameConverter({ width, height, supersample, straightAlpha }) {
  const renderedRowBytes = width * supersample * 4;
  const outputRowBytes = width * 4;
  return (rendered, output) => {
    for (let outputRow = 0; outputRow < height; outputRow += 1) {
      const topSourceRow = (height - 1 - outputRow) * supersample;
      const target = outputRow * outputRowBytes;
      if (supersample === 1) {
        const source = topSourceRow * renderedRowBytes;
        for (let offset = 0; offset < outputRowBytes; offset += 1) output[target + offset] = rendered[source + offset];
      } else {
        averageBlockRow(rendered, output, { width, supersample, topSourceRow, renderedRowBytes, target });
      }
    }
    if (straightAlpha) unpremultiply(output);
  };
}

function averageBlockRow(rendered, output, { width, supersample, topSourceRow, renderedRowBytes, target }) {
  const samples = supersample * supersample;
  const half = samples >> 1;
  for (let column = 0; column < width; column += 1) {
    for (let channel = 0; channel < 4; channel += 1) {
      let sum = 0;
      for (let rowOffset = 0; rowOffset < supersample; rowOffset += 1) {
        const rowStart = (topSourceRow + rowOffset) * renderedRowBytes + column * supersample * 4 + channel;
        for (let columnOffset = 0; columnOffset < supersample; columnOffset += 1) sum += rendered[rowStart + columnOffset * 4];
      }
      output[target + column * 4 + channel] = Math.floor((sum + half) / samples);
    }
  }
}

/** Divides colour by alpha where alpha is partial, in place. */
function unpremultiply(pixels) {
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = pixels[index + 3];
    if (alpha === 0 || alpha === 255) continue;
    for (let channel = 0; channel < 3; channel += 1) pixels[index + channel] = Math.min(255, Math.round((pixels[index + channel] * 255) / alpha));
  }
}
