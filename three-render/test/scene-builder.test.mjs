/** The scene builder with the real three.js (no GL context needed to build and pose a scene). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as THREE from "three";
import { TextGeometry } from "three/examples/jsm/geometries/TextGeometry.js";
import { Font } from "three/examples/jsm/loaders/FontLoader.js";
import { buildThreeScene } from "../lib/scene-builder.mjs";
import { resolveScene } from "../lib/scene-spec.mjs";

const fontData = JSON.parse(await readFile(new URL(import.meta.resolve("three/examples/fonts/helvetiker_bold.typeface.json")), "utf8"));
const images = new Map([["logo.png", { width: 2, height: 1, data: new Uint8Array(8).fill(255) }]]);
const dependencies = { THREE, TextGeometry, Font, fontData, images };

const base = {
  id: "t", title: "T", description: "D",
  colors: { background: "#202020" },
  camera: { position: [0, 0, 9], animations: [{ property: "position.z", keyframes: [[0, 10], ["end", 8]] }] },
  lights: [{ type: "ambient" }, { type: "hemisphere" }, { type: "directional" }, { type: "point", intensity: 10 }],
  objects: [
    {
      id: "word", type: "text", text: "HELLO WORLD LONG TEXT", fit_width: 2, position: [0, 1, 0], scale: 2,
      animations: [
        { property: "scale.all", keyframes: [[0, 0.5], [2, 1]] },
        { property: "rotation.y", keyframes: [[0, 1]] },
        { property: "rotation.y", spin: 0.25 },
        { property: "position.y", keyframes: [[0, 1], [2, 3]] },
        { property: "scale.x", keyframes: [[0, 1], [2, 2]] },
      ],
    },
    { id: "fade", type: "box", material: { type: "basic", color: "#ff0000", opacity: 0.8 }, animations: [{ property: "opacity", keyframes: [[0, 0], [1, 0.8]] }] },
    { id: "logo", type: "image-plane", image: "logo.png", height: 2 },
  ],
};
const build = (overrides = {}, scene = {}) => buildThreeScene(dependencies, resolveScene({ ...base, ...overrides }, { template: "t", duration: 4, ...scene }));

test("tracks pose an object: keyframes set, scale keys multiply the base scale, spins add turns", () => {
  const { objects, pose } = build();
  const { object } = objects.get("word");
  pose(2);
  assert.equal(object.position.y, 3);
  assert.ok(Math.abs(object.rotation.y - (1 + Math.PI)) < 1e-9, "1 rad from the key plus a quarter turn per second for 2 s");
  const fit = object.scale.y / 2; // scale.y = base 2 * fit * uniform 1
  assert.ok(fit > 0 && fit < 1, "long text is shrunk to fit");
  assert.ok(Math.abs(object.scale.x - object.scale.y * 2) < 1e-9, "scale.x doubled by its track");
  pose(0);
  assert.ok(Math.abs(object.scale.y - fit * 2 * 0.5) < 1e-9, "scale.all starts at 0.5");
});

test("a pose depends on the time only, not on the poses before it", () => {
  const { objects, camera, pose } = build();
  const snapshot = () => [objects.get("word").object.matrix.clone().elements.join(), camera.position.toArray().join()];
  pose(1.3);
  objects.get("word").object.updateMatrix();
  const first = snapshot();
  pose(3.9);
  pose(0);
  pose(1.3);
  objects.get("word").object.updateMatrix();
  assert.deepEqual(snapshot(), first);
});

test("fitted text is never wider than fit_width at full scale, and short text is not enlarged", () => {
  const widthOf = (text) => {
    const { objects, pose } = build({ objects: [{ id: "w", type: "text", text, fit_width: 2 }] });
    pose(0);
    const { object } = objects.get("w");
    object.geometry.computeBoundingBox();
    return (object.geometry.boundingBox.max.x - object.geometry.boundingBox.min.x) * object.scale.x;
  };
  assert.ok(widthOf("A VERY LONG HEADLINE INDEED") <= 2 + 1e-6);
  assert.ok(widthOf("Hi") < 2);
});

test("the camera follows its tracks and the background follows the scene", () => {
  const { camera, pose, scene } = build();
  pose(0);
  assert.equal(camera.position.z, 10);
  pose(4);
  assert.equal(camera.position.z, 8);
  assert.equal(scene.background.getHexString(), "202020");
  assert.equal(build({}, { background: "transparent" }).scene.background, null);
});

test("opacity tracks make a material transparent; a picture becomes a texture with its aspect ratio", () => {
  const { objects, pose } = build();
  assert.equal(objects.get("fade").material.transparent, true);
  pose(0.5);
  assert.ok(Math.abs(objects.get("fade").material.opacity - 0.4) < 1e-9);
  const logo = objects.get("logo");
  assert.equal(logo.material.map.image.width, 2);
  logo.object.geometry.computeBoundingBox();
  assert.equal(logo.object.geometry.boundingBox.max.x * 2, 4, "plane is 4 wide for a 2:1 picture 2 high");
  assert.equal(logo.material.transparent, true);
});

test("lights of every type are added, and a picture that was not decoded is an error", () => {
  const { scene } = build();
  assert.deepEqual(scene.children.filter((child) => child.isLight).map((light) => light.type).sort(), ["AmbientLight", "DirectionalLight", "HemisphereLight", "PointLight"]);
  assert.throws(() => buildThreeScene({ ...dependencies, images: new Map() }, resolveScene(base, { template: "t" })), /was not decoded/);
});
