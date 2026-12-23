import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { buildManifest } from "../lib/shared/operations.mjs";
import { sandboxPermissionsFor } from "../../scripts/lib/plugin-sandbox.mjs";
import { pluginDefinition } from "../definition.mjs";
import { PAGE_ID, TEST_ENVIRONMENT, isInvalidInput, notionError } from "./helpers.mjs";

const UPLOAD_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function run(operationName, args, { responses = [], environment = {}, source = "node" } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  const runOperation = createOperationRunner(pluginDefinition, { ...TEST_ENVIRONMENT, ...environment }, { fetchImpl: recordingFetch, resolveHostAddresses: async () => ["93.184.216.34"] });
  const outcome = await runOperation(operationName, args, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls };
}

function withUploadDirectory(callback) {
  const directory = mkdtempSync(join(tmpdir(), "notion-upload-"));
  writeFileSync(join(directory, "shot.png"), PNG_BYTES);
  return callback(directory).finally(() => rmSync(directory, { recursive: true, force: true }));
}

const uploadResponses = [
  { body: { object: "file_upload", id: UPLOAD_ID, status: "pending", upload_url: `https://api.notion.com/v1/file_uploads/${UPLOAD_ID}/send` } },
  { body: { object: "file_upload", id: UPLOAD_ID, status: "uploaded" } },
];

test("manifest: the upload folder is a read grant and both operations are write tools", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.deepEqual(sandboxPermissionsFor(pluginDefinition).fs, { read: ["${GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR}"], write: [] });
  assert.ok(manifest.permissions.env.includes("NOTION_API_UPLOAD_DIR"));
  const effects = Object.fromEntries(manifest.tools.map((tool) => [tool.name, tool.effects]));
  assert.deepEqual(effects.upload_file, ["write"]);
  assert.deepEqual(effects.attach_file, ["write"]);
});

test("upload_file creates the upload, then sends the bytes as multipart field `file` with Notion's auth", () =>
  withUploadDirectory(async (directory) => {
    const { output, error, calls } = await run("upload_file", { file: join(directory, "shot.png"), filename: "login.png" }, { responses: uploadResponses, environment: { NOTION_API_UPLOAD_DIR: directory } });
    if (error) throw error;
    assert.equal(calls[0].url, "https://api.notion.com/v1/file_uploads");
    assert.deepEqual(calls[0].json, { mode: "single_part", filename: "login.png", content_type: "image/png" });
    assert.equal(calls[1].url, `https://api.notion.com/v1/file_uploads/${UPLOAD_ID}/send`);
    assert.equal(calls[1].headers.authorization, "Bearer ntn_test_secret_token");
    assert.equal(calls[1].headers["notion-version"], "2026-03-11");
    assert.equal(calls[1].headers["content-type"], undefined, "fetch sets the multipart boundary itself");
    const sentFile = calls[1].formData.get("file");
    assert.equal(sentFile.name, "login.png");
    assert.equal(sentFile.type, "image/png");
    assert.deepEqual(Buffer.from(await sentFile.arrayBuffer()), PNG_BYTES);
    assert.deepEqual(output.data, { file_upload_id: UPLOAD_ID, filename: "login.png", content_type: "image/png", size: PNG_BYTES.length, status: "uploaded" });
  }));

test("upload_file takes the folder from the sandbox grant when its own variable is unset", () =>
  withUploadDirectory(async (directory) => {
    const { error, calls } = await run("upload_file", { file: join(directory, "shot.png") }, { responses: uploadResponses, environment: { GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR: directory } });
    if (error) throw error;
    assert.equal(calls[0].json.filename, "shot.png");
  }));

test("upload_file refuses a local path without a folder, outside it, and missing files; no request is sent", () =>
  withUploadDirectory(async (directory) => {
    const noFolder = await run("upload_file", { file: join(directory, "shot.png") });
    assert.ok(isInvalidInput(noFolder.error) && /NOTION_API_UPLOAD_DIR/.test(noFolder.error.message));
    // A file that exists on every system, next to the upload folder and not in it.
    const outsideDirectory = mkdtempSync(join(tmpdir(), "notion-outside-"));
    writeFileSync(join(outsideDirectory, "hostname"), "host");
    const outside = await run("upload_file", { file: join(outsideDirectory, "hostname") }, { environment: { NOTION_API_UPLOAD_DIR: directory } }).finally(() => rmSync(outsideDirectory, { recursive: true, force: true }));
    assert.ok(isInvalidInput(outside.error) && /outside/.test(outside.error.message));
    const missing = await run("upload_file", { file: join(directory, "nope.png") }, { environment: { NOTION_API_UPLOAD_DIR: directory } });
    assert.ok(isInvalidInput(missing.error) && /does not exist/.test(missing.error.message));
    const notHttps = await run("upload_file", { file: "ftp://example.com/a.png" }, { environment: { NOTION_API_UPLOAD_DIR: directory } });
    assert.ok(isInvalidInput(notHttps.error));
    for (const outcome of [noFolder, outside, missing, notHttps]) assert.equal(outcome.calls.length, 0);
  }));

test("upload_file downloads an https source through the public-host guard and uploads it", async () => {
  const { output, error, calls } = await run("upload_file", { file: "https://shots.example.com/a.png", filename: "a.png" }, {
    responses: [{ body: "unused" }, ...uploadResponses],
  });
  if (error) assert.fail(error.message);
  assert.equal(calls[0].url, "https://shots.example.com/a.png");
  assert.equal(calls[1].url, "https://api.notion.com/v1/file_uploads");
  assert.equal(output.data.file_upload_id, UPLOAD_ID);
});

test("upload_file maps a Notion error on the send step and never retries an unknown outcome", () =>
  withUploadDirectory(async (directory) => {
    const environment = { NOTION_API_UPLOAD_DIR: directory };
    const rejected = await run("upload_file", { file: join(directory, "shot.png") }, { environment, responses: [uploadResponses[0], notionError(400, "validation_error", "File too large")] });
    assert.equal(rejected.error.kind, "invalid_input");
    assert.match(rejected.error.message, /File too large/);
    const unknown = await run("upload_file", { file: join(directory, "shot.png") }, { environment, responses: [uploadResponses[0], { status: 503, body: {} }] });
    assert.equal(unknown.error.retryable, false);
    assert.match(unknown.error.message, /file_uploads\/aaaaaaaa/);
    assert.equal(unknown.calls.length, 2, "the send is not repeated");
  }));

test("attach_file appends an image block that points at the upload", async () => {
  const { error, calls } = await run("attach_file", { file_upload_id: UPLOAD_ID, page_id: PAGE_ID, block_type: "image", caption: "Login screen" }, { responses: [{ body: { results: [] } }] });
  if (error) throw error;
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].path, `/v1/blocks/${PAGE_ID}/children`);
  assert.deepEqual(calls[0].json, {
    children: [{ object: "block", type: "image", image: { type: "file_upload", file_upload: { id: UPLOAD_ID }, caption: [{ type: "text", text: { content: "Login screen" } }] } }],
  });
});

test("attach_file adds to a Files property and keeps the files already there", async () => {
  const page = {
    properties: {
      Screenshot: {
        type: "files",
        files: [
          { name: "old.png", type: "file", file: { url: "https://prod-files.example/old.png", expiry_time: "2026-12-16T10:00:00Z" } },
          { name: "link", type: "external", external: { url: "https://example.com/x.png" }, extra: "dropped" },
        ],
      },
    },
  };
  const { error, calls } = await run("attach_file", { file_upload_id: UPLOAD_ID, page_id: PAGE_ID, property_name: "Screenshot", name: "web.png" }, { responses: [{ body: page }, { body: {} }] });
  if (error) throw error;
  assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), [`GET /v1/pages/${PAGE_ID}`, `PATCH /v1/pages/${PAGE_ID}`]);
  assert.deepEqual(calls[1].json.properties.Screenshot.files, [
    { name: "old.png", type: "file", file: { url: "https://prod-files.example/old.png", expiry_time: "2026-12-16T10:00:00Z" } },
    { name: "link", type: "external", external: { url: "https://example.com/x.png" } },
    { name: "web.png", type: "file_upload", file_upload: { id: UPLOAD_ID } },
  ]);
});

test("attach_file with replace overwrites the property and takes the name from the upload", async () => {
  const { error, calls } = await run("attach_file", { file_upload_id: UPLOAD_ID, page_id: PAGE_ID, property_name: "Screenshot", replace: true }, { responses: [{ body: { id: UPLOAD_ID, filename: "web.png" } }, { body: {} }] });
  if (error) throw error;
  assert.deepEqual(calls.map((call) => `${call.method} ${call.path}`), [`GET /v1/file_uploads/${UPLOAD_ID}`, `PATCH /v1/pages/${PAGE_ID}`]);
  assert.deepEqual(calls[1].json, { properties: { Screenshot: { files: [{ name: "web.png", type: "file_upload", file_upload: { id: UPLOAD_ID } }] } } });
});

// Each case: args -> invalid_input message pattern; the property cases read the page first, the others send nothing.
const ATTACH_VALIDATION_CASES = [
  [{ file_upload_id: "not-a-uuid", page_id: PAGE_ID }, /dashed UUID/],
  [{ file_upload_id: UPLOAD_ID, page_id: PAGE_ID, replace: true }, /only applies with `property_name`/],
  [{ file_upload_id: UPLOAD_ID, page_id: PAGE_ID, property_name: "Screenshot", caption: "x" }, /apply to blocks/],
];
for (const [args, pattern] of ATTACH_VALIDATION_CASES) {
  test(`attach_file rejects ${JSON.stringify(args).slice(0, 70)}`, async () => {
    const { error, calls } = await run("attach_file", args);
    assert.ok(isInvalidInput(error) && pattern.test(error.message), error?.message);
    assert.equal(calls.length, 0);
  });
}

test("attach_file refuses a property that is not a Files property or does not exist", async () => {
  const page = { properties: { Name: { type: "title" } } };
  const wrongType = await run("attach_file", { file_upload_id: UPLOAD_ID, page_id: PAGE_ID, property_name: "Name", name: "a.png" }, { responses: [{ body: page }] });
  assert.ok(isInvalidInput(wrongType.error) && /not a Files property/.test(wrongType.error.message));
  const unknown = await run("attach_file", { file_upload_id: UPLOAD_ID, page_id: PAGE_ID, property_name: "Nope", name: "a.png" }, { responses: [{ body: page }] });
  assert.ok(isInvalidInput(unknown.error) && /properties are: Name/.test(unknown.error.message));
});
