import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SCRIPT_SCHEMA } from "../lib/script.mjs";
import { createVoiceProvider } from "../lib/voice.mjs";
import { normaliseNiche } from "../lib/niche.mjs";
import { readWavInfo } from "../lib/wav.mjs";
import { AS_NODE, AS_TOOL, SAMPLE_SCRIPT, createFakeFfmpeg, createRoutingFetch, createRunner, openAiRoutes, withFolder } from "./helpers.mjs";

test("generate_script sends one strict-schema Responses call and returns the checked script with the niche's hashtags first", async () => {
  await withFolder(async (folder) => {
    await writeFile(join(folder, "fakta-unik-details-20261101-000000-aaaaaaaa.json"), JSON.stringify({ title: "Video lama" }));
    const fetchImpl = createRoutingFetch(openAiRoutes());
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl })("generate_script", { niche: "fakta-unik", topic: "bawang" }, AS_NODE);
    assert.equal(fetchImpl.calls.length, 1);
    const [call] = fetchImpl.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.headers.authorization, "Bearer test-openai-key");
    assert.deepEqual(Object.keys(call.json).sort(), ["input", "instructions", "model", "reasoning", "store", "text"]);
    assert.equal(call.json.model, "gpt-5-mini");
    assert.equal(call.json.store, false);
    assert.deepEqual(call.json.reasoning, { effort: "low" });
    assert.deepEqual(call.json.text.format, { type: "json_schema", name: "short_video_script", strict: true, schema: SCRIPT_SCHEMA });
    assert.match(call.json.input, /Topic of this video: bawang/);
    assert.match(call.json.input, /Do not repeat these recent videos: Video lama/);
    assert.equal(result.data.script.title, SAMPLE_SCRIPT.title);
    assert.deepEqual(result.data.script.hashtags, ["#faktaunik", "#sains", "#bawang"]);
    assert.equal(result.data.spoken_words, 30);
    assert.match(result.data.summary, /^Kenapa Bawang/);
  });
});

test("a paid call that fails is not retried and says where to check the bill; the key never shows", async () => {
  const fetchImpl = createRoutingFetch([{ match: () => true, reply: () => ({ status: 500, json: { error: { message: "server exploded test-openai-key" } } }) }]);
  await assert.rejects(createRunner({}, { fetchImpl })("generate_script", { niche: "fakta-unik" }, AS_NODE), (error) => {
    assert.match(error.message, /platform\.openai\.com\/usage/);
    assert.equal(error.message.includes("test-openai-key"), false);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(fetchImpl.calls.length, 1);
});

test("a refusal and a missing key are clear errors", async () => {
  const refusing = createRoutingFetch([{ match: () => true, reply: () => ({ json: { output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] } }) }]);
  await assert.rejects(createRunner({}, { fetchImpl: refusing })("generate_script", { niche: "fakta-unik" }, AS_NODE), /refused/);
  const runOperation = createRunner({ OPENAI_API_KEY: "" }, { fetchImpl: createRoutingFetch([]) });
  await assert.rejects(runOperation("generate_script", { niche: "fakta-unik" }, AS_NODE), { kind: "auth_error" });
});

test("render_video: voice, word timing, one ffmpeg render and one cover; the video, cover and details land in the output folder", async () => {
  await withFolder(async (folder) => {
    const fetchImpl = createRoutingFetch(openAiRoutes({ voiceSeconds: 20 }));
    const runProcess = createFakeFfmpeg();
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl, runProcess })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_TOOL);
    const [speech, transcription] = fetchImpl.calls;
    assert.equal(speech.url, "https://api.openai.com/v1/audio/speech");
    assert.equal(speech.json.model, "gpt-4o-mini-tts");
    assert.equal(speech.json.voice, "coral");
    assert.equal(speech.json.response_format, "wav");
    assert.equal(speech.json.speed, 1.05);
    assert.match(speech.json.instructions, /bahasa Indonesia/);
    assert.equal(speech.json.input, "Pernah nangis pas motong bawang? Bawang melepas gas saat dipotong. Gas itu bertemu air di mata dan jadi asam ringan. Dinginkan bawang dulu supaya gasnya berkurang. Follow untuk fakta lain!");
    assert.equal(transcription.url, "https://api.openai.com/v1/audio/transcriptions");
    assert.deepEqual(["model", "response_format", "timestamp_granularities[]", "language"].map((name) => transcription.formData.get(name)), ["whisper-1", "verbose_json", "word", "id"]);
    assert.match(transcription.formData.get("prompt"), /^Pernah nangis/);
    assert.equal(runProcess.runs.length, 2);
    assert.ok(runProcess.runs[0].args.includes("libx264"));
    assert.equal(result.data.duration_seconds, 21.2);
    assert.equal(result.data.speed_factor, 1);
    const names = (await readdir(folder)).sort();
    assert.equal(names.length, 3);
    assert.match(names[0], /^fakta-unik-\d{8}-\d{6}-[0-9a-f]{8}\.mp4$/);
    assert.match(names[1], /^fakta-unik-cover-.*\.jpg$/);
    assert.match(names[2], /^fakta-unik-details-.*\.json$/);
    const details = JSON.parse(await readFile(join(folder, names[2]), "utf8"));
    assert.deepEqual([details.title, details.niche, details.duration_seconds, details.voice.provider], [SAMPLE_SCRIPT.title, "fakta-unik", 21.2, "openai"]);
    assert.equal(result.data.path, join(folder, names[0]));
  });
});

test("render_video pads a short voice to 15 s and speeds up a slightly long one", async () => {
  await withFolder(async (folder) => {
    const short = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 8 })), runProcess: createFakeFfmpeg() })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE);
    assert.equal(short.data.duration_seconds, 15);
    // 64 s of voice: sped up by 64/58.8; the fake ffmpeg writes no real WAV, so the faster file is read as such.
    const runProcess = async (request) => {
      runProcess.runs.push(request);
      const target = request.args[request.args.length - 1].replace(/^file:/, "");
      const { silentWav } = await import("./helpers.mjs");
      await writeFile(target, request.args.includes("pcm_s16le") ? silentWav(58.8) : Buffer.from("media"));
      return { exitCode: 0, signalCode: null, stdout: Buffer.alloc(0), stderr: "" };
    };
    runProcess.runs = [];
    const long = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 64 })), runProcess })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE);
    assert.equal(long.data.speed_factor, 1.09);
    assert.equal(long.data.duration_seconds, 60);
    assert.ok(runProcess.runs[0].args.includes("atempo=1.0884"));
    // 80 s is too long even when spoken faster: refused before anything is transcribed or rendered.
    const fetchImpl = createRoutingFetch(openAiRoutes({ voiceSeconds: 80 }));
    const refusedRuns = createFakeFfmpeg();
    await assert.rejects(createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl, runProcess: refusedRuns })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE), /shorten the script/);
    assert.equal(refusedRuns.runs.length, 0);
    assert.equal(fetchImpl.calls.length, 1);
  });
});

test("a failed render keeps nothing in the output folder", async () => {
  await withFolder(async (folder) => {
    const runProcess = createFakeFfmpeg({ exitCode: 1, stderr: "Conversion failed!" });
    await assert.rejects(createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch(openAiRoutes()), runProcess })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE), /Conversion failed/);
    assert.deepEqual(await readdir(folder), []);
  });
});

test("render_video needs the output folder and reads music only from the allowed folders", async () => {
  await assert.rejects(createRunner({}, { fetchImpl: createRoutingFetch(openAiRoutes()), runProcess: createFakeFfmpeg() })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE), { kind: "setup_required" });
  await withFolder(async (folder) => {
    await assert.rejects(createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch(openAiRoutes()), runProcess: createFakeFfmpeg() })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, music: "/etc/passwd" }, AS_NODE), { kind: "not_found" });
  });
});

test("the ElevenLabs voice asks for raw 24 kHz PCM with the niche's voice id and wraps it as WAV", async () => {
  const niche = normaliseNiche({ id: "a", name: "A", topic: "T", language: "en", voice: { provider: "elevenlabs", elevenlabs_voice_id: "Voice1234abcd", speed: 1.1 } }, "a.json");
  const fetchImpl = createRoutingFetch([{ match: () => true, reply: () => ({ bytes: Buffer.alloc(48000) }) }]);
  const provider = createVoiceProvider(niche, { elevenlabsKey: "test-eleven-key", fetchImpl });
  const voice = await provider.synthesize({ text: "Hello there" });
  const [call] = fetchImpl.calls;
  assert.equal(call.url, "https://api.elevenlabs.io/v1/text-to-speech/Voice1234abcd?output_format=pcm_24000");
  assert.equal(call.headers["xi-api-key"], "test-eleven-key");
  assert.deepEqual(call.json, { text: "Hello there", model_id: "eleven_multilingual_v2", language_code: "en", voice_settings: { stability: 0.45, similarity_boost: 0.8, speed: 1.1 } });
  assert.equal(readWavInfo(voice.wav).durationSeconds, 1);
  assert.equal(voice.provider, "elevenlabs");
  const failing = createRoutingFetch([{ match: () => true, reply: () => ({ status: 503, json: { detail: { message: "busy" } } }) }]);
  await assert.rejects(createVoiceProvider(niche, { elevenlabsKey: "k-123", fetchImpl: failing }).synthesize({ text: "x" }), (error) => /elevenlabs\.io > Usage/.test(error.message) && error.retryable === false);
});
