import { test } from "node:test";
import assert from "node:assert/strict";
import { EASINGS, normaliseTrack, sampleKeyframes, sampleSpin } from "../lib/animation.mjs";

const track = (overrides) => normaliseTrack({ property: "position.x", keyframes: [[0, 0], [2, 10]], ...overrides }, 4, "t");

test("keyframes interpolate linearly and hold their first and last value outside the range", () => {
  const linear = track({});
  assert.equal(sampleKeyframes(linear, -1), 0);
  assert.equal(sampleKeyframes(linear, 1), 5);
  assert.equal(sampleKeyframes(linear, 2), 10);
  assert.equal(sampleKeyframes(linear, 99), 10);
});

test("negative and `end` times count from the end of the clip, and keys are sorted", () => {
  const sorted = track({ keyframes: [["end", 8], [-3, 2], [0, 0]] });
  assert.deepEqual(sorted.keyframes, [[0, 0], [1, 2], [4, 8]]);
  assert.equal(sampleKeyframes(sorted, 2.5), 5);
});

test("every easing starts at 0, ends at 1 and is finite in between", () => {
  for (const [name, easing] of Object.entries(EASINGS)) {
    assert.ok(Math.abs(easing(0)) < 1e-9, `${name}(0)`);
    assert.ok(Math.abs(easing(1) - 1) < 1e-9, `${name}(1)`);
    for (let step = 1; step < 10; step += 1) assert.ok(Number.isFinite(easing(step / 10)), `${name} at ${step / 10}`);
  }
  assert.ok(EASINGS.easeOutBack(0.8) > 1, "easeOutBack overshoots");
  assert.equal(sampleKeyframes(track({ easing: "easeOutQuad" }), 1), 7.5);
});

test("a spin track adds turns per second and has no keyframes", () => {
  const spin = normaliseTrack({ property: "rotation.y", spin: 0.25 }, 4, "t");
  assert.equal(sampleKeyframes(spin, 1), null);
  assert.ok(Math.abs(sampleSpin(spin, 2) - Math.PI) < 1e-9);
});

test("malformed tracks are invalid_input with the path", () => {
  const bad = [
    [{ property: "visible", keyframes: [[0, 1]] }, /property must be one of/],
    [{ property: "rotation.y" }, /exactly one of keyframes or spin/],
    [{ property: "rotation.y", spin: 1, keyframes: [[0, 1]] }, /exactly one of keyframes or spin/],
    [{ property: "position.x", spin: 1 }, /spin works on rotation/],
    [{ property: "rotation.y", spin: 99 }, /between -10 and 10/],
    [{ property: "position.x", keyframes: [] }, /1 to 64/],
    [{ property: "position.x", keyframes: [[0]] }, /\[seconds, value\] pair/],
    [{ property: "position.x", keyframes: [["soon", 1]] }, /\[seconds, value\] pair/],
    [{ property: "position.x", keyframes: [[0, "1"]] }, /\[seconds, value\] pair/],
    [{ property: "position.x", keyframes: [[0, 1]], easing: "bouncy" }, /easing must be one of/],
    ["nope", /must be an object/],
  ];
  for (const [input, message] of bad) assert.throws(() => normaliseTrack(input, 4, "objects[0].animations[1]"), { kind: "invalid_input", message });
});
