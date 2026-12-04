import { test } from "node:test";
import assert from "node:assert/strict";
import { createFrameConverter } from "../lib/frame-pixels.mjs";

const pixels = (...values) => Uint8Array.from(values.flat());

test("rows are flipped: readPixels gives the bottom row first, ffmpeg wants the top row first", () => {
  const rendered = pixels([1, 1, 1, 255], [2, 2, 2, 255], [3, 3, 3, 255], [4, 4, 4, 255]); // 2 wide, 2 high: bottom row 1,2; top row 3,4
  const output = Buffer.alloc(16);
  createFrameConverter({ width: 2, height: 2, supersample: 1, straightAlpha: false })(rendered, output);
  assert.deepEqual([...output], [3, 3, 3, 255, 4, 4, 4, 255, 1, 1, 1, 255, 2, 2, 2, 255]);
});

test("supersample 2 averages each 2x2 block, rounding to nearest, and flips", () => {
  // 2x2 output from 4x4 rendered: bottom-left block is rows 0-1 of the rendered buffer.
  const row = (...values) => values.flatMap((value) => [value, value, value, 255]);
  const rendered = pixels(row(0, 10, 100, 100), row(10, 10, 100, 101), row(50, 50, 200, 200), row(51, 50, 200, 200));
  const output = Buffer.alloc(16);
  createFrameConverter({ width: 2, height: 2, supersample: 2, straightAlpha: false })(rendered, output);
  assert.deepEqual([output[0], output[4], output[8], output[12]], [50, 200, 8, 100]); // top row (from the rendered top rows 2-3), bottom row
  assert.equal(output[3], 255);
});

test("straight alpha undoes the premultiplied colour and leaves opaque and empty pixels alone", () => {
  const rendered = pixels([50, 25, 0, 100], [0, 0, 0, 0], [10, 20, 30, 255], [255, 255, 255, 51]);
  const output = Buffer.alloc(16);
  createFrameConverter({ width: 4, height: 1, supersample: 1, straightAlpha: true })(rendered, output);
  assert.deepEqual([...output], [128, 64, 0, 100, 0, 0, 0, 0, 10, 20, 30, 255, 255, 255, 255, 51]);
});

test("premultiplied colour above alpha (rounding noise) is clamped to 255", () => {
  const output = Buffer.alloc(4);
  createFrameConverter({ width: 1, height: 1, supersample: 1, straightAlpha: true })(pixels([40, 0, 0, 20]), output);
  assert.equal(output[0], 255);
});
