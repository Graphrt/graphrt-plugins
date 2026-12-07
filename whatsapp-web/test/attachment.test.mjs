import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isMediaFile, resolveAttachment } from "../lib/attachment.mjs";

const publicDns = async () => ["93.184.216.34"];

async function withDirectories(testBody) {
  const rootDirectory = await mkdtemp(join(tmpdir(), "wa-attach-"));
  const allowedDirectory = join(rootDirectory, "outbox");
  const privateDirectory = join(rootDirectory, "private");
  await mkdir(allowedDirectory);
  await mkdir(privateDirectory);
  try {
    await testBody({ allowedDirectory, privateDirectory });
  } finally {
    await rm(rootDirectory, { recursive: true, force: true });
  }
}

test("isMediaFile tells photos/videos from documents", () => {
  assert.equal(isMediaFile("/a/b/photo.JPG"), true);
  assert.equal(isMediaFile("clip.mp4"), true);
  assert.equal(isMediaFile("invoice.pdf"), false);
});

test("a local file inside an allowed directory is accepted", () =>
  withDirectories(async ({ allowedDirectory }) => {
    const filePath = join(allowedDirectory, "invoice.pdf");
    await writeFile(filePath, "pdf");
    const attachment = await resolveAttachment(filePath, { allowedDirectories: [allowedDirectory] });
    assert.ok(attachment.filePath.endsWith("invoice.pdf"));
  }));

test("local files are refused when no directory is allowed", () =>
  withDirectories(async ({ allowedDirectory }) => {
    const filePath = join(allowedDirectory, "a.txt");
    await writeFile(filePath, "x");
    await assert.rejects(resolveAttachment(filePath, { allowedDirectories: [] }), (error) => error.kind === "invalid_input" && /WHATSAPP_WEB_ALLOWED_FILE_DIRS/.test(error.message));
  }));

test("a file outside the allowed directories is refused, also through a symlink", () =>
  withDirectories(async ({ allowedDirectory, privateDirectory }) => {
    const secretPath = join(privateDirectory, "id_rsa");
    await writeFile(secretPath, "secret");
    await assert.rejects(resolveAttachment(secretPath, { allowedDirectories: [allowedDirectory] }), { kind: "invalid_input" });
    const linkPath = join(allowedDirectory, "innocent.txt");
    await symlink(secretPath, linkPath);
    await assert.rejects(resolveAttachment(linkPath, { allowedDirectories: [allowedDirectory] }), { kind: "invalid_input" });
  }));

test("a missing local file is not_found", () =>
  withDirectories(async ({ allowedDirectory }) => {
    await assert.rejects(resolveAttachment(join(allowedDirectory, "nope.png"), { allowedDirectories: [allowedDirectory] }), { kind: "not_found" });
  }));

test("an https URL is downloaded to a temporary file that cleanup removes", async () => {
  const fakeFetch = async (url) => new Response("image-bytes", { status: 200, headers: { "content-length": "11" } });
  const attachment = await resolveAttachment("https://files.example.com/path/photo%201.png?x=1", { allowedDirectories: [], fetchImpl: fakeFetch, resolveHostAddresses: publicDns });
  assert.ok(attachment.filePath.endsWith("photo 1.png"));
  assert.equal(await readFile(attachment.filePath, "utf8"), "image-bytes");
  await attachment.cleanup();
  assert.equal(existsSync(dirname(attachment.filePath)), false);
});

/** A body that yields `chunkCount` chunks of `chunkSize` bytes, then `finish(controller)` (close by default). */
function createCountingBody({ chunkCount, chunkSize = 10, finish = (controller) => controller.close() }) {
  const body = { pulls: 0 };
  body.stream = new ReadableStream({
    pull(controller) {
      body.pulls += 1;
      if (body.pulls > chunkCount) return finish(controller);
      controller.enqueue(new Uint8Array(chunkSize));
    },
  });
  return body;
}

test("a URL body without content-length is streamed and stopped as soon as it passes the size limit", async () => {
  const body = createCountingBody({ chunkCount: 100 });
  const fakeFetch = async () => new Response(body.stream, { status: 200 });
  await assert.rejects(resolveAttachment("https://x.example/big.bin", { allowedDirectories: [], fetchImpl: fakeFetch, resolveHostAddresses: publicDns, maxBytes: 25 }), { kind: "invalid_input" });
  assert.ok(body.pulls <= 4, `stopped reading early (read ${body.pulls} chunks)`);
});

test("a download that breaks mid-body is a network_error", async () => {
  const body = createCountingBody({ chunkCount: 1, finish: (controller) => controller.error(new TypeError("terminated")) });
  const fakeFetch = async () => new Response(body.stream, { status: 200 });
  await assert.rejects(resolveAttachment("https://x.example/a.png", { allowedDirectories: [], fetchImpl: fakeFetch, resolveHostAddresses: publicDns }), (error) => error.kind === "network_error" && /a\.png/.test(error.message));
});

test("a download that cannot connect is a network_error", async () => {
  const fakeFetch = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(resolveAttachment("https://x.example/a.png", { allowedDirectories: [], fetchImpl: fakeFetch, resolveHostAddresses: publicDns }), { kind: "network_error" });
});

test("a download cancelled mid-body is cancelled", async () => {
  const controller = new AbortController();
  const body = createCountingBody({
    chunkCount: 1,
    finish: (streamController) => {
      controller.abort();
      streamController.error(new DOMException("aborted", "AbortError"));
    },
  });
  const fakeFetch = async () => new Response(body.stream, { status: 200 });
  await assert.rejects(resolveAttachment("https://x.example/a.png", { allowedDirectories: [], fetchImpl: fakeFetch, resolveHostAddresses: publicDns, signal: controller.signal }), { kind: "cancelled" });
});

test("URL failures map to not_found / invalid_input", async () => {
  const notFoundFetch = async () => new Response("", { status: 404 });
  await assert.rejects(resolveAttachment("https://x.example/a.png", { allowedDirectories: [], fetchImpl: notFoundFetch, resolveHostAddresses: publicDns }), { kind: "not_found" });
  const hugeFetch = async () => new Response("", { status: 200, headers: { "content-length": String(500 * 1024 * 1024) } });
  await assert.rejects(resolveAttachment("https://x.example/a.png", { allowedDirectories: [], fetchImpl: hugeFetch, resolveHostAddresses: publicDns }), { kind: "invalid_input" });
  await assert.rejects(resolveAttachment("ftp://x.example/a.png", { allowedDirectories: [] }), { kind: "invalid_input" });
});

test("a URL on a private or loopback address is refused before any request (SSRF)", async () => {
  let requests = 0;
  const countingFetch = async () => {
    requests += 1;
    return new Response("x", { status: 200 });
  };
  const privateDns = async () => ["10.0.0.5"];
  await assert.rejects(resolveAttachment("https://internal.example/a.png", { allowedDirectories: [], fetchImpl: countingFetch, resolveHostAddresses: privateDns }), { kind: "invalid_input" });
  await assert.rejects(resolveAttachment("https://127.0.0.1/a.png", { allowedDirectories: [], fetchImpl: countingFetch }), { kind: "invalid_input" });
  await assert.rejects(resolveAttachment("https://169.254.169.254/latest/meta-data", { allowedDirectories: [], fetchImpl: countingFetch }), { kind: "invalid_input" });
  assert.equal(requests, 0);
});

test("a redirect to an internal address is refused, a redirect to a public one is followed", async () => {
  const dns = async (hostname) => (hostname === "cdn.example" ? ["93.184.216.34"] : ["192.168.1.10"]);
  const redirectTo = (location) => async (url) =>
    url.startsWith("https://start.example") ? new Response(null, { status: 302, headers: { location } }) : new Response("ok", { status: 200 });
  const privateDns = async (hostname) => (hostname === "start.example" ? ["93.184.216.34"] : dns(hostname));
  await assert.rejects(resolveAttachment("https://start.example/a.png", { allowedDirectories: [], fetchImpl: redirectTo("https://intranet.example/secret"), resolveHostAddresses: privateDns }), { kind: "invalid_input" });
  const attachment = await resolveAttachment("https://start.example/a.png", { allowedDirectories: [], fetchImpl: redirectTo("https://cdn.example/a.png"), resolveHostAddresses: privateDns });
  assert.equal(await readFile(attachment.filePath, "utf8"), "ok");
  await attachment.cleanup();
});
