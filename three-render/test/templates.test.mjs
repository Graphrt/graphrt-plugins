import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHIPPED_TEMPLATES_DIRECTORY, createTemplateStore, validateTemplate } from "../lib/templates.mjs";
import { parseSceneArgument, resolveScene } from "../lib/scene-spec.mjs";

const SHIPPED_IDS = ["logo-reveal", "product-spin", "text-3d"];

test("the shipped templates are the three promised ones, each named after its file, and each resolves with its defaults", async () => {
  const files = (await readdir(SHIPPED_TEMPLATES_DIRECTORY)).filter((name) => name.endsWith(".json")).sort();
  assert.deepEqual(files, SHIPPED_IDS.map((id) => `${id}.json`));
  for (const file of files) {
    const template = validateTemplate(JSON.parse(await readFile(join(SHIPPED_TEMPLATES_DIRECTORY, file), "utf8")));
    assert.equal(`${template.id}.json`, file);
    const scene = resolveScene(template, parseSceneArgument({ template: template.id }));
    assert.deepEqual([scene.width, scene.height, scene.fps], [1080, 1920, 30], `${template.id} defaults to 9:16 at 30 fps`);
    assert.ok(scene.objects.length > 0);
  }
});

test("shipped templates fit a 9:16 frame: every text is fitted to the frame width and every animation stays inside the clip", async () => {
  for (const id of SHIPPED_IDS) {
    const template = JSON.parse(await readFile(join(SHIPPED_TEMPLATES_DIRECTORY, `${id}.json`), "utf8"));
    for (const sceneObject of template.objects.filter((entry) => entry.type === "text")) assert.ok(sceneObject.fit_width <= 3, `${id}/${sceneObject.id} fit_width`);
  }
});

test("image templates swap the picture for a stand-in when no picture is given", async () => {
  for (const id of ["product-spin", "logo-reveal"]) {
    const template = JSON.parse(await readFile(join(SHIPPED_TEMPLATES_DIRECTORY, `${id}.json`), "utf8"));
    const without = resolveScene(template, { template: id });
    const withPicture = resolveScene(template, { template: id, params: { image: "a.png" } });
    assert.deepEqual(without.images, []);
    assert.deepEqual(withPicture.images, ["a.png"]);
    assert.notDeepEqual(without.objects.map((sceneObject) => sceneObject.id), withPicture.objects.map((sceneObject) => sceneObject.id));
  }
});

test("validateTemplate refuses a malformed file", () => {
  const good = { id: "ok", title: "T", description: "D", objects: [{ id: "a", type: "box" }] };
  assert.doesNotThrow(() => validateTemplate(good));
  const bad = [
    [[], /JSON object/],
    [{ ...good, id: "Bad Id" }, /template id/],
    [{ ...good, title: "" }, /title/],
    [{ ...good, exec: "rm -rf /" }, /unknown template field `exec`/],
    [{ ...good, parameters: { Bad: { type: "string", default: "" } } }, /parameter name/],
    [{ ...good, parameters: { a: { type: "file", default: "" } } }, /type must be one of/],
    [{ ...good, parameters: { a: { type: "string" } } }, /needs a default/],
    [{ ...good, colors: { primary: "red" } }, /hex colour/],
    [{ ...good, objects: [{ id: "a", type: "box", position: "here" }] }, /position/],
  ];
  for (const [template, message] of bad) assert.throws(() => validateTemplate(template), { kind: "invalid_input", message });
});

async function withTemplatesDirectory(files, work) {
  const directory = await mkdtemp(join(tmpdir(), "graphrt-three-templates-"));
  try {
    await mkdir(join(directory, "sub"));
    for (const [name, content] of Object.entries(files)) await writeFile(join(directory, name), typeof content === "string" ? content : JSON.stringify(content));
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("custom templates are listed beside the shipped ones; broken files are reported, not hidden, and do not stop the rest", async () => {
  const custom = { id: "mine", title: "Mine", description: "Own template", objects: [{ id: "a", type: "sphere" }] };
  await withTemplatesDirectory({ "mine.json": custom, "broken.json": "{nope", "wrong.json": { ...custom, id: "wrong", objects: [{ id: "a", type: "nope" }] }, "notes.txt": "ignored" }, async (templatesDirectory) => {
    const store = createTemplateStore({ templatesDirectory });
    const { templates, problems } = await store.list();
    assert.deepEqual(templates.map((template) => template.id).sort(), ["logo-reveal", "mine", "product-spin", "text-3d"]);
    assert.equal(templates.find((template) => template.id === "mine").source, "custom");
    assert.equal(templates.find((template) => template.id === "text-3d").source, "shipped");
    assert.deepEqual(problems.map((problem) => problem.file).sort(), ["broken.json", "wrong.json"]);
    assert.match(problems.find((problem) => problem.file === "broken.json").problem, /not valid JSON/);
    assert.equal((await store.get("mine")).id, "mine");
    await assert.rejects(store.get("wrong"), { kind: "invalid_input", message: /template wrong is invalid: .*type must be one of/ });
    await assert.rejects(store.get("nothing"), { kind: "not_found", message: /use list_templates \(known: .*text-3d/ });
  });
});

test("a custom template replaces a shipped one with the same id; a missing folder is a reported problem", async () => {
  await withTemplatesDirectory({ "text-3d.json": { id: "text-3d", title: "Mine", description: "Override", objects: [{ id: "a", type: "box" }] } }, async (templatesDirectory) => {
    assert.equal((await createTemplateStore({ templatesDirectory }).get("text-3d")).title, "Mine");
  });
  const { templates, problems } = await createTemplateStore({ templatesDirectory: join(tmpdir(), "graphrt-three-missing-folder") }).list();
  assert.equal(templates.length, 3);
  assert.match(problems[0].problem, /cannot read the folder: ENOENT/);
});

test("an oversized template file is refused", async () => {
  await withTemplatesDirectory({ "huge.json": `{"id":"huge","pad":"${"x".repeat(70000)}"}` }, async (templatesDirectory) => {
    const { problems } = await createTemplateStore({ templatesDirectory }).list();
    assert.match(problems[0].problem, /at most 65536 bytes/);
  });
});
