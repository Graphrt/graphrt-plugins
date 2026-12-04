import { test } from "node:test";
import assert from "node:assert/strict";
import { LIMITS, assertRenderBudget, parseSceneArgument, resolveScene } from "../lib/scene-spec.mjs";

const template = (overrides = {}) => ({
  id: "t", title: "T", description: "D",
  parameters: {
    text: { type: "string", default: "Hi", maxLength: 10 },
    spin: { type: "number", default: 0.5, minimum: -1, maximum: 1 },
    count: { type: "integer", default: 2, minimum: 1, maximum: 5 },
    shiny: { type: "boolean", default: false },
    tint: { type: "color", default: "#00ff00" },
    image: { type: "image", default: "" },
  },
  colors: { primary: "#ff0000", background: "#101010" },
  camera: { position: [0, 0, 9] },
  lights: [{ type: "point", color: "$primary", intensity: 5 }],
  objects: [
    { id: "word", type: "text", text: "{{text}}", depth: 0.2, material: { color: "$primary" }, animations: [{ property: "rotation.y", spin: "{{spin}}" }] },
    { id: "pic", type: "image-plane", if: "image", image: "{{image}}" },
    { id: "stand-in", type: "sphere", if: "!image", radius: "{{count}}", material: { color: "{{tint}}", opacity: 0.5 } },
  ],
  ...overrides,
});
const resolve = (scene = {}, base = template()) => resolveScene(base, parseSceneArgument({ template: "t", ...scene }));

test("defaults come from the template and tokens are substituted with typed values", () => {
  const scene = resolve();
  assert.deepEqual([scene.width, scene.height, scene.fps, scene.duration, scene.frames], [1080, 1920, 30, 4, 120]);
  assert.equal(scene.background, "#101010");
  assert.equal(scene.lights[0].color, "#ff0000");
  assert.deepEqual(scene.objects.map((sceneObject) => sceneObject.id), ["word", "stand-in"]);
  assert.equal(scene.objects[0].text, "Hi");
  assert.equal(scene.objects[0].animations[0].spin, 0.5);
  assert.equal(scene.objects[1].radius, 2);
  assert.equal(scene.objects[1].material.color, "#00ff00");
  assert.equal(scene.objects[1].material.opacity, 0.5);
});

test("the request overrides parameters, colours, time, size and background; numbers may arrive as strings", () => {
  const scene = resolve({ params: { text: "Halo", spin: "0.75", count: "3", shiny: "true" }, colors: { primary: "#F00" }, duration: "2.5", fps: "24", width: "540", height: "960", background: "transparent" });
  assert.equal(scene.objects[0].text, "Halo");
  assert.equal(scene.objects[0].animations[0].spin, 0.75);
  assert.equal(scene.objects[1].radius, 3);
  assert.equal(scene.lights[0].color, "#ff0000");
  assert.deepEqual([scene.width, scene.height, scene.fps, scene.duration, scene.frames], [540, 960, 24, 2.5, 60]);
  assert.equal(scene.background, "transparent");
});

test("`if` switches objects on and off, and a picture is collected for the renderer", () => {
  const withImage = resolve({ params: { image: "logo.png" } });
  assert.deepEqual(withImage.objects.map((sceneObject) => sceneObject.id), ["word", "pic"]);
  assert.deepEqual(withImage.images, ["logo.png"]);
  assert.deepEqual(resolve().images, []);
});

test("an empty parameter falls back to its default", () => {
  assert.equal(resolve({ params: { text: "" } }).objects[0].text, "Hi");
});

test("scene arguments: unknown keys, non-objects and a missing template are refused", () => {
  assert.equal(parseSceneArgument({ template: "t" }).template, "t");
  assert.throws(() => parseSceneArgument("{nope"), { kind: "invalid_input", message: /JSON object/ });
  assert.throws(() => parseSceneArgument([]), { kind: "invalid_input" });
  assert.throws(() => parseSceneArgument({ template: "t", script: "alert(1)" }), { kind: "invalid_input", message: /scene\.script is not a known field/ });
  assert.throws(() => parseSceneArgument({}), { kind: "invalid_input", message: /scene\.template is required/ });
});

test("out-of-bounds and mistyped values are invalid_input and name the field", () => {
  const cases = [
    [{ params: { nope: 1 } }, /scene\.params\.nope is not a parameter of template t \(it has: text, spin/],
    [{ params: { text: "x".repeat(11) } }, /scene\.params\.text must be at most 10 characters/],
    [{ params: { text: "a\nb" } }, /control characters/],
    [{ params: { spin: 2 } }, /scene\.params\.spin must be a number from -1 to 1/],
    [{ params: { spin: "fast" } }, /scene\.params\.spin/],
    [{ params: { count: 1.5 } }, /whole number/],
    [{ params: { shiny: "maybe" } }, /true or false/],
    [{ params: { tint: "green" } }, /hex colour/],
    [{ colors: { nope: "#fff" } }, /scene\.colors\.nope is not a colour of template t/],
    [{ colors: { primary: "red" } }, /scene\.colors\.primary must be a hex colour/],
    [{ duration: LIMITS.maxDurationSeconds + 1 }, /scene\.duration/],
    [{ duration: 0 }, /scene\.duration/],
    [{ fps: 61 }, /scene\.fps/],
    [{ fps: 29.5 }, /whole number/],
    [{ width: 63 }, /scene\.width/],
    [{ height: 5000 }, /scene\.height/],
    [{ background: "blue" }, /scene\.background/],
  ];
  for (const [scene, message] of cases) assert.throws(() => resolve(scene), { kind: "invalid_input", message });
});

test("a template that uses an unknown token, object type or field is refused", () => {
  const withObject = (sceneObject) => template({ objects: [sceneObject] });
  const bad = [
    [withObject({ id: "a", type: "text", text: "{{missing}}" }), /unknown parameter \{\{missing\}\}/],
    [withObject({ id: "a", type: "box", material: { color: "$missing" } }), /unknown colour \$missing/],
    [withObject({ id: "a", type: "script" }), /type must be one of/],
    [withObject({ id: "a", type: "box", if: "missing" }), /unknown parameter "missing"/],
    [template({ objects: [{ id: "a", type: "box" }, { id: "a", type: "box" }] }), /unique/],
    [withObject({ id: "a", type: "box", position: [0, 0] }), /list of 3 numbers/],
    [withObject({ id: "a", type: "box", scale: 0 }), /scale/],
    [withObject({ id: "a", type: "text", text: " " }), /non-empty/],
    [withObject({ id: "a", type: "image-plane", image: "" }), /image must be a file path/],
    [withObject({ id: "a", type: "box", material: { type: "shader" } }), /material\.type/],
    [withObject({ id: "a", type: "box", animations: [{ property: "visible", spin: 1 }] }), /animations\[0\]\.property/],
    [template({ lights: [{ type: "laser" }] }), /lights\[0\]\.type/],
    [template({ camera: { animations: [{ property: "rotation.y", spin: 1 }] } }), /camera\.animations can animate position/],
    [template({ objects: Array.from({ length: LIMITS.maxObjects + 1 }, (_, index) => ({ id: `o${index}`, type: "box" })) }), /at most 40 objects/],
  ];
  for (const [badTemplate, message] of bad) assert.throws(() => resolve({}, badTemplate), { kind: "invalid_input", message });
});

test("the pixel budget counts supersampling", () => {
  const scene = resolve();
  assert.doesNotThrow(() => assertRenderBudget(scene, 2));
  assert.throws(() => assertRenderBudget({ width: 4096, height: 4096 }, 2), { kind: "invalid_input", message: /more than/ });
});
