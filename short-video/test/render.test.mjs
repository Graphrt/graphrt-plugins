import { test } from "node:test";
import assert from "node:assert/strict";
import { assColour, assTime, buildMotionDocument, escapeText, seededRandom, wrapText } from "../lib/motion.mjs";
import { buildBackgroundSource, buildCoverArguments, buildRenderArguments, buildTempoArguments, escapeFilterPath, runFfmpeg } from "../lib/render.mjs";
import { normaliseNiche } from "../lib/niche.mjs";
import { normaliseScript } from "../lib/script.mjs";
import { SAMPLE_SCRIPT } from "./helpers.mjs";

const niche = normaliseNiche({ id: "a", name: "Fakta {Unik}", topic: "t", visual: { palette: ["#0B1026", "#3B1C71", "#C026D3"], accent: "#FACC15", handle: "@akun" } }, "a.json");
const script = normaliseScript(SAMPLE_SCRIPT);
const parts = [{ start: 0, end: 3 }, { start: 3, end: 7 }, { start: 7, end: 11 }, { start: 11, end: 15 }, { start: 15, end: 18 }];
const captionLines = [{ start: 0.1, end: 1, words: [{ text: "PERNAH", start: 0.1, end: 0.5 }, { text: "NANGIS{\\b1}", start: 0.5, end: 1 }] }];

test("the motion document is 1080x1920 with the bundled font, deterministic, and every event inside the video", () => {
  const document = buildMotionDocument({ niche, script, parts, captionLines, totalSeconds: 18 });
  assert.equal(buildMotionDocument({ niche, script, parts, captionLines, totalSeconds: 18 }), document);
  assert.match(document, /PlayResX: 1080\nPlayResY: 1920/);
  assert.match(document, /Style: Headline,Inter SemiBold,120,/);
  const events = document.split("\n").filter((line) => line.startsWith("Dialogue:"));
  assert.ok(events.length > 30);
  for (const event of events) {
    const [, start, end] = /^Dialogue: \d+,([^,]+),([^,]+),/.exec(event);
    const seconds = (time) => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    assert.ok(seconds(start) >= 0 && seconds(end) <= 18 && seconds(end) > seconds(start), event);
  }
  // Each scene's headline, its counter and the end card with the handle are there.
  for (const text of ["Gas Bawang", "01/03", "03/03", "Follow untuk", "@akun"]) assert.ok(document.includes(text), text);
  // Text from the niche or the script can never open an override block.
  assert.ok(document.includes("FAKTA (UNIK)"));
  assert.ok(document.includes("NANGIS(/b1)"));
  // The spoken word lights up in the accent colour.
  assert.ok(document.includes(`{\\1c${assColour("#FACC15")}\\fscx112\\fscy112}PERNAH`));
});

test("ASS helpers: colours, times, escaping, wrapping, seeded random", () => {
  assert.equal(assColour("#FACC15"), "&H15CCFA&");
  assert.equal(assTime(3725.456), "1:02:05.46");
  assert.equal(escapeText("a{b}\\c\nd"), "a(b)/c d");
  assert.deepEqual(wrapText("satu dua tiga empat lima", 9), ["satu dua", "tiga", "empat", "lima"]);
  const first = seededRandom("x");
  const second = seededRandom("x");
  assert.deepEqual([first(), first()], [second(), second()]);
});

test("the render arguments make H.264 + AAC 1080x1920 at 30 fps from the gradient, voice and motion layer", () => {
  const args = buildRenderArguments({ visual: niche.visual, seconds: 18, seed: 7, voicePath: "/tmp/v.wav", assPath: "/tmp/m.ass", outputPath: "/out/x.mp4", platform: "linux" });
  assert.deepEqual(args.slice(0, 8), ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-f", "lavfi", "-i"]);
  assert.equal(args[8], "gradients=s=1080x1920:r=30:d=18.00:c0=0x0B1026:c1=0x3B1C71:c2=0xC026D3:nb_colors=3:type=linear:speed=0.012:seed=7");
  const option = (name) => args[args.indexOf(name) + 1];
  assert.equal(option("-c:v"), "libx264");
  assert.equal(option("-pix_fmt"), "yuv420p");
  assert.equal(option("-r"), "30");
  assert.equal(option("-c:a"), "aac");
  assert.equal(option("-t"), "18.00");
  assert.equal(option("-movflags"), "+faststart");
  // fontsdir is the plugin's own fonts folder, a real path: on a Windows checkout it holds escaped backslashes.
  assert.match(option("-filter_complex"), /^\[0:v\]vignette=angle=PI\/5,ass=filename=\/tmp\/m\.ass:fontsdir=.*fonts(?:\/|\\+),format=yuv420p\[v\];\[1:a\]aresample=48000,loudnorm=I=-14:TP=-1\.5:LRA=11,apad\[a\]$/);
  assert.deepEqual(args.slice(-2), ["-n", "file:/out/x.mp4"]);
  assert.equal(args.includes("-stream_loop"), false);
  const withMusic = buildRenderArguments({ visual: niche.visual, seconds: 18, seed: 7, voicePath: "/tmp/v.wav", assPath: "/tmp/m.ass", musicPath: "/music/a.mp3", outputPath: "/out/x.mp4", platform: "linux" });
  assert.deepEqual(withMusic.slice(withMusic.indexOf("-stream_loop"), withMusic.indexOf("-stream_loop") + 4), ["-stream_loop", "-1", "-protocol_whitelist", "file"]);
  assert.ok(withMusic.includes("-format_whitelist"), "music is read with a demuxer allowlist");
  assert.equal(withMusic[withMusic.indexOf("file:/music/a.mp3") - 1], "-i");
  assert.match(withMusic[withMusic.indexOf("-filter_complex") + 1], /\[2:a\]aresample=48000,volume=0\.12,afade=t=out:st=16\.50:d=1\.5\[music\];\[voice\]\[music\]amix=inputs=2:duration=first:normalize=0\[a\]$/);
  assert.equal(buildBackgroundSource({ ...niche.visual, background: "spiral" }, 15, 1).includes("type=spiral"), true);
});

test("tempo and cover arguments", () => {
  assert.deepEqual(buildTempoArguments("/t/a.wav", "/t/b.wav", 1.1).slice(5), ["-i", "file:/t/a.wav", "-filter:a", "atempo=1.1000", "-c:a", "pcm_s16le", "-y", "file:/t/b.wav"]);
  assert.deepEqual(buildCoverArguments("/o/v.mp4", "/o/c.jpg", 1.5).slice(5), ["-ss", "1.50", "-i", "file:/o/v.mp4", "-frames:v", "1", "-q:v", "3", "-f", "image2", "-n", "file:/o/c.jpg"]);
});

test("filter paths are escaped for both ffmpeg parsers; control characters are refused", () => {
  assert.equal(escapeFilterPath("/tmp/it's [a],b;c:d", "linux"), "/tmp/it\\\\\\'s \\[a\\]\\,b\\;c\\\\:d");
  assert.equal(escapeFilterPath("C:\\Users\\me\\m.ass", "win32"), "C\\\\:/Users/me/m.ass");
  assert.throws(() => escapeFilterPath("/tmp/a\nb", "linux"), { kind: "setup_required" });
});

test("an ffmpeg without libass or libx264 is a setup problem; other failures carry ffmpeg's last lines", async () => {
  const failing = (stderr) => async () => ({ exitCode: 1, signalCode: null, stdout: Buffer.alloc(0), stderr });
  await assert.rejects(runFfmpeg(failing("[AVFilterGraph] No such filter: 'ass'"), { command: "ffmpeg", args: [] }), { kind: "setup_required" });
  await assert.rejects(runFfmpeg(failing("Unknown encoder 'libx264'"), { command: "ffmpeg", args: [] }), { kind: "setup_required" });
  await assert.rejects(runFfmpeg(failing("/music/a.mp3: Invalid data found when processing input"), { command: "ffmpeg", args: [] }), { kind: "invalid_input" });
  await assert.rejects(runFfmpeg(failing("one\ntwo\nboom"), { command: "ffmpeg", args: [] }), (error) => error.kind === "plugin_error" && /one \| two \| boom/.test(error.message));
});
