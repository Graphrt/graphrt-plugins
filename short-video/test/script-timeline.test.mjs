import { test } from "node:test";
import assert from "node:assert/strict";
import { buildScriptPrompt, normaliseScript, SCRIPT_SCHEMA, spokenText } from "../lib/script.mjs";
import { buildCaptionLines, placeParts, restorePunctuation } from "../lib/timeline.mjs";
import { normaliseNiche } from "../lib/niche.mjs";
import { mergeHashtags, summariseScript } from "../operations/script.mjs";
import { pcm16ToWav, readWavInfo } from "../lib/wav.mjs";
import { SAMPLE_SCRIPT } from "./helpers.mjs";

test("the schema is strict: every object closes its properties and requires all of them", () => {
  const check = (schema) => {
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
      Object.values(schema.properties).forEach(check);
    }
    if (schema.type === "array") check(schema.items);
  };
  check(SCRIPT_SCHEMA);
});

test("the prompt asks for the niche's language, length and scene count, and lists titles to avoid", () => {
  const niche = normaliseNiche({ id: "a", name: "Fakta", topic: "Sains", duration_seconds: 30, tone: "santai", topic_ideas: ["langit biru"] }, "a.json");
  const prompt = buildScriptPrompt(niche, { topic: "", avoidTitles: ["Lama"] });
  assert.equal(prompt.targetWords, 69);
  assert.equal(prompt.sceneCount, 3);
  assert.match(prompt.instructions, /Indonesian/);
  assert.match(prompt.instructions, /62 to 76 words/);
  assert.match(prompt.instructions, /Tone: santai/);
  assert.match(prompt.input, /No topic is given/);
  assert.match(prompt.input, /langit biru/);
  assert.match(prompt.input, /Do not repeat these recent videos: Lama/);
  assert.match(buildScriptPrompt(niche, { topic: "Petir" }).input, /Topic of this video: Petir/);
});

test("a script is trimmed, hashtags cleaned, and a JSON string accepted", () => {
  const script = normaliseScript(JSON.stringify({ ...SAMPLE_SCRIPT, title: "  Judul   baru ", hashtags: ["bawang", "#sains!", "##x", "", 4] }));
  assert.equal(script.title, "Judul baru");
  assert.deepEqual(script.hashtags, ["#bawang", "#sains", "#x"]);
  assert.equal(spokenText(script).startsWith("Pernah nangis"), true);
  assert.ok(spokenText(script).endsWith("Follow untuk fakta lain!"));
});

test("a broken script names its problems", () => {
  assert.throws(() => normaliseScript({ title: "", hook: "x".repeat(300), scenes: [{ narration: "a" }] }), (error) => {
    for (const part of ["`title` is required", "`hook` is longer", "2 to 8 scenes", "scenes[0].headline"]) assert.ok(error.message.includes(part), part);
    return error.kind === "invalid_input";
  });
  assert.throws(() => normaliseScript("not json"), /script object/);
  assert.throws(() => normaliseScript({ ...SAMPLE_SCRIPT, scenes: Array.from({ length: 4 }, () => ({ narration: "kata ".repeat(79).trim(), headline: "h" })) }), /spoken text is longer/);
});

test("hashtags merge the niche's first, once whatever the case", () => {
  assert.deepEqual(mergeHashtags(["#faktaunik", "#sains"], ["#FaktaUnik", "#Sains", "#Bawang"]), ["#faktaunik", "#sains", "#Bawang"]);
});

test("the approval summary lists title, hook, scenes, CTA, caption and hashtags", () => {
  const summary = summariseScript(normaliseScript(SAMPLE_SCRIPT));
  assert.deepEqual(summary.split("\n").slice(0, 3), ["Kenapa Bawang Bikin Mata Perih?", "Hook: Pernah nangis pas motong bawang?", "1. [Gas Bawang] Bawang melepas gas saat dipotong."]);
  assert.match(summary, /#bawang #Sains$/);
});

test("punctuation from the transcript is put back on the timed words, even when words differ", () => {
  const words = [{ word: "Tahukah", start: 0, end: 0.7 }, { word: "kamu", start: 0.7, end: 1.4 }, { word: "Kucing", start: 2.1, end: 2.3 }, { word: "16", start: 3.2, end: 3.9 }, { word: "jam", start: 3.9, end: 4.2 }];
  const restored = restorePunctuation(words, "Tahukah kamu? Kucing tidur 16 jam.");
  assert.deepEqual(restored.map((word) => word.word), ["Tahukah", "kamu?", "Kucing", "16", "jam."]);
});

test("caption lines break at punctuation, pauses, the word limit and the line length, and hold until the next", () => {
  const timed = [
    ["SATU", 0, 0.3], ["DUA,", 0.3, 0.6], ["TIGA", 0.6, 0.9], ["EMPAT", 0.9, 1.2], ["LIMA", 1.2, 1.5], ["ENAM", 1.5, 1.8], ["TUJUH.", 3.0, 3.3], ["sangatpanjangsekalikata", 3.4, 3.8],
  ].map(([word, start, end]) => ({ word, start, end }));
  const lines = buildCaptionLines(timed, { wordsPerLine: 3, uppercase: true });
  assert.deepEqual(lines.map((line) => line.words.map((word) => word.text).join(" ")), ["SATU DUA,", "TIGA EMPAT LIMA", "ENAM", "TUJUH.", "SANGATPANJANGSEKALIKATA"]);
  assert.equal(lines[0].end, lines[1].start);
  assert.equal(lines[2].end, 1.8 + 0.25);
});

test("parts are placed by their share of the words and cover the whole video without gaps", () => {
  const words = Array.from({ length: 20 }, (_, index) => ({ word: `w${index}`, start: index, end: index + 0.9 }));
  const parts = placeParts(["a b c d e", "f g h i j k l m n o", "p q r s t"], words, 22);
  assert.deepEqual(parts, [{ start: 0, end: 5 }, { start: 5, end: 15 }, { start: 15, end: 22 }]);
  const squeezed = placeParts(["a", "b", "c"], [{ word: "a", start: 0, end: 0.1 }], 15);
  assert.ok(squeezed[1].start >= 0.4 && squeezed[2].start >= squeezed[1].start + 0.4);
});

test("a WAV's length is read from its bytes, also when the header says the size is unknown", () => {
  const wav = pcm16ToWav(Buffer.alloc(48000), 24000);
  assert.equal(readWavInfo(wav).durationSeconds, 1);
  const streamed = Buffer.from(wav);
  streamed.writeUInt32LE(0xffffffff, 4);
  streamed.writeUInt32LE(0xffffffff, 40);
  assert.equal(readWavInfo(streamed).durationSeconds, 1);
  assert.throws(() => readWavInfo(Buffer.from("not a wav file at all, just some text here....")), { kind: "api_error" });
});
