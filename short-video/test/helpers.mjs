/**
 * Test helpers: temp folders, a routing fake fetch (JSON and binary answers), a fake WAV, canned OpenAI answers,
 * a recording fake ffmpeg, and a runner over the real plugin definition.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";
import { pcm16ToWav } from "../lib/wav.mjs";

export const AS_NODE = { source: "node" };
export const AS_TOOL = { source: "tool" };
export const FFMPEG = process.env.SHORT_VIDEO_TEST_FFMPEG || "ffmpeg";
const ffmpegFilters = spawnSync(FFMPEG, ["-hide_banner", "-filters"], { encoding: "utf8" });
const HAS_FFMPEG = ffmpegFilters.status === 0 && /\bass\b/.test(ffmpegFilters.stdout) && /\bgradients\b/.test(ffmpegFilters.stdout);
/** Why the tests that run a real ffmpeg are skipped, or false to run them. */
export const SKIP_WITHOUT_FFMPEG = HAS_FFMPEG || process.env.FFMPEG_TESTS_REQUIRED === "1" ? false : "ffmpeg with libass and the gradients source is not installed";

/**
 * Makes a temp folder (real path) and removes it after work.
 *
 * @param work - `async (folder) => result` (function)
 * @returns Promise of work's result
 */
export async function withFolder(work) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "short-video-test-")));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * A silent mono 24 kHz WAV of the given length.
 *
 * @param seconds - Length (number)
 * @returns WAV bytes (Buffer)
 */
export function silentWav(seconds) {
  return pcm16ToWav(Buffer.alloc(Math.round(seconds * 24000) * 2), 24000);
}

/** A script that passes normaliseScript. */
export const SAMPLE_SCRIPT = Object.freeze({
  title: "Kenapa Bawang Bikin Mata Perih?",
  hook: "Pernah nangis pas motong bawang?",
  scenes: [
    { narration: "Bawang melepas gas saat dipotong.", headline: "Gas Bawang", keyword: "Gas" },
    { narration: "Gas itu bertemu air di mata dan jadi asam ringan.", headline: "Mata Perih", keyword: "Iritasi" },
    { narration: "Dinginkan bawang dulu supaya gasnya berkurang.", headline: "Tips Dingin", keyword: "Tips" },
  ],
  call_to_action: "Follow untuk fakta lain!",
  caption: "Kenapa bawang bikin mata perih?",
  hashtags: ["#bawang", "#Sains"],
});

/**
 * The words Whisper would return for a text, spread evenly over `seconds`.
 *
 * @param text - Spoken text (string)
 * @param seconds - Length (number)
 * @returns Transcription body (object)
 */
export function fakeTranscription(text, seconds) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const step = seconds / tokens.length;
  return {
    text,
    duration: seconds,
    words: tokens.map((token, index) => ({ word: token.replace(/[.,!?]/g, ""), start: index * step, end: (index + 0.8) * step })),
  };
}

/**
 * A fake fetch that answers by route and records each call.
 *
 * @param routes - `[{match: (url, init) => boolean, reply: (call) => {status?, json?, bytes?, headers?}}]`; a route
 *   is used for every call it matches, in order of the list (Array<object>)
 * @returns fetch function with `calls` (`{url, method, headers, json, body, formData}`) (function)
 */
export function createRoutingFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body };
    if (typeof init.body === "string") {
      try {
        call.json = JSON.parse(init.body);
      } catch {
        call.json = undefined;
      }
    }
    if (init.body instanceof FormData) call.formData = init.body;
    calls.push(call);
    const route = routes.find((candidate) => candidate.match(call.url, call));
    if (!route) return new Response(JSON.stringify({ error: { message: `no route for ${call.url}` } }), { status: 599 });
    const reply = route.reply(call);
    if (reply.bytes) return new Response(reply.bytes, { status: reply.status ?? 200, headers: reply.headers ?? { "content-type": "application/octet-stream" } });
    return new Response(reply.json === undefined ? "" : JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { "content-type": "application/json", ...reply.headers } });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/** Routes that answer the three OpenAI calls. */
export function openAiRoutes({ script = SAMPLE_SCRIPT, voiceSeconds = 20, transcription } = {}) {
  return [
    { match: (url) => url === "https://api.openai.com/v1/responses", reply: () => ({ json: { status: "completed", output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: JSON.stringify(script) }] }], usage: { total_tokens: 10 } } }) },
    { match: (url) => url === "https://api.openai.com/v1/audio/speech", reply: () => ({ bytes: silentWav(voiceSeconds), headers: { "content-type": "audio/wav" } }) },
    { match: (url) => url === "https://api.openai.com/v1/audio/transcriptions", reply: () => ({ json: transcription ?? fakeTranscription("Pernah nangis pas motong bawang? Bawang melepas gas saat dipotong. Gas itu bertemu air di mata dan jadi asam ringan. Dinginkan bawang dulu supaya gasnya berkurang. Follow untuk fakta lain!", voiceSeconds) }) },
  ];
}

/**
 * A fake ffmpeg: records each run and writes a small file to the last argument's `file:` path.
 *
 * @param options - `{exitCode, stderr}` for a failing ffmpeg (object, optional)
 * @returns runProcess function with `runs` (function)
 */
export function createFakeFfmpeg({ exitCode = 0, stderr = "" } = {}) {
  const runs = [];
  const runProcess = async (request) => {
    runs.push(request);
    if (exitCode === 0) {
      const target = request.args[request.args.length - 1].replace(/^file:/, "");
      await writeFile(target, Buffer.from("fake media"));
    }
    return { exitCode, signalCode: null, stdout: Buffer.alloc(0), stdoutTruncated: false, stderr };
  };
  runProcess.runs = runs;
  return runProcess;
}

/**
 * A runner over the real definition with fakes.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - Definition dependencies (object)
 * @returns `(operation, args, options) => Promise` (function)
 */
export function createRunner(environment, dependencies = {}) {
  return createOperationRunner(createPluginDefinition(dependencies), { OPENAI_API_KEY: "test-openai-key", ...environment });
}
