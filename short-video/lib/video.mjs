/**
 * One video from a script: voice -> (speed-up when a little too long) -> word timestamps -> motion layer ->
 * render -> cover image -> details file. Only finished, size-checked files reach the output folder; everything
 * in between lives in a private temp directory that is removed afterwards.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { invalidInput, operationFailed, throwIfCancelled } from "./errors.mjs";
import { MAX_SECONDS, MIN_SECONDS } from "./niche.mjs";
import { buildMotionDocument, seededRandom } from "./motion.mjs";
import { buildCaptionLines, placeParts, restorePunctuation } from "./timeline.mjs";
import { buildCoverArguments, buildRenderArguments, buildTempoArguments, runFfmpeg } from "./render.mjs";
import { spokenText } from "./script.mjs";
import { pcm16ToWav, readWavInfo } from "./wav.mjs";
import { describeOutputFile } from "./file-access.mjs";
import { resolveOverlayStart } from "./overlays.mjs";

/** Room after the last word for the end card to settle. */
const OUTRO_SECONDS = 1.2;
/** The longest voice that still fits a 60 s video with its outro. */
const MAX_VOICE_SECONDS = MAX_SECONDS - OUTRO_SECONDS;
/** A faster voice than this sounds rushed; the script must be shortened instead. */
const MAX_SPEED_FACTOR = 1.25;

/**
 * Makes the video.
 *
 * @param client - From createShortVideoClient (object)
 * @param request - `{niche, script, musicPath, overlays, preview, signal}`; `preview` makes a silent video with evenly timed captions and no paid call; `script` is normalised; `overlays` is `[{path, at, position, scale}]` with resolved clip paths (object)
 * @returns `{video, cover, details, durationSeconds, voiceSeconds, speedFactor, captionLines, voice}` (object)
 */
export async function produceVideo(client, { niche, script, musicPath, overlays = [], preview = false, signal }) {
  const spoken = spokenText(script);
  const voice = preview ? previewVoice(spoken) : await (await client.voiceProvider(niche)).synthesize({ text: spoken, signal });
  throwIfCancelled(signal, "The video");
  return client.withScratchDirectory(async (scratch) => {
    let voicePath = join(scratch, "voice.wav");
    await writeFile(voicePath, voice.wav, { mode: 0o600 });
    let voiceInfo = readWavInfo(voice.wav);
    let voiceBytes = voice.wav;
    let speedFactor = 1;
    if (voiceInfo.durationSeconds > MAX_VOICE_SECONDS) {
      speedFactor = voiceInfo.durationSeconds / MAX_VOICE_SECONDS;
      if (speedFactor > MAX_SPEED_FACTOR) {
        throw invalidInput(`The voice is ${voiceInfo.durationSeconds.toFixed(1)} s long, too long for a ${MAX_SECONDS} s video even when spoken faster; shorten the script (about ${Math.round((MAX_VOICE_SECONDS / voiceInfo.durationSeconds) * 100)}% of its length) and try again`);
      }
      const fasterPath = join(scratch, "voice-faster.wav");
      await runFfmpeg(client.runProcess, { command: client.settings.ffmpegCommand, args: buildTempoArguments(voicePath, fasterPath, speedFactor), timeoutMs: client.settings.timeoutMs, signal });
      voicePath = fasterPath;
      voiceBytes = await readFile(fasterPath);
      voiceInfo = readWavInfo(voiceBytes);
    }
    const transcript = preview ? previewTranscript(spoken, voiceInfo.durationSeconds) : await (await client.openai()).transcribeWords({ wav: voiceBytes, language: niche.language, prompt: spoken, signal });
    throwIfCancelled(signal, "The video");
    const voiceSeconds = voiceInfo.durationSeconds;
    const durationSeconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, voiceSeconds + OUTRO_SECONDS));
    const words = restorePunctuation(transcript.words, transcript.text);
    const partTexts = [script.hook, ...script.scenes.map((scene) => scene.narration), ...(script.call_to_action ? [script.call_to_action] : [])];
    const parts = placeParts(partTexts, words, durationSeconds);
    const captionLines = buildCaptionLines(words, { wordsPerLine: niche.captions.words_per_line, uppercase: niche.captions.uppercase });
    const assPath = join(scratch, "motion.ass");
    await writeFile(assPath, buildMotionDocument({ niche, script, parts, captionLines, totalSeconds: durationSeconds }), { mode: 0o600 });

    const placedOverlays = overlays.map((overlay) => ({
      ...overlay,
      start: resolveOverlayStart(overlay.at, { parts, sceneCount: script.scenes.length, hasCallToAction: Boolean(script.call_to_action), totalSeconds: durationSeconds }),
    }));
    const seed = Math.floor(seededRandom(script.title)() * 1000000);
    const video = await renderInto(client, { nameHint: niche.id, extension: "mp4" }, (outputPath) => buildRenderArguments({
      visual: niche.visual, seconds: durationSeconds, seed, voicePath, assPath, musicPath, overlays: placedOverlays, outputPath, threads: 4,
    }), signal);
    const coverAt = Math.min(Math.max(0.6, parts[0].end - 0.3), 2.5);
    const cover = await renderInto(client, { nameHint: `${niche.id}-cover`, extension: "jpg" }, (outputPath) => buildCoverArguments(video.path, outputPath, coverAt), signal);
    const details = await client.fileAccess.writeOutputFile({ nameHint: `${niche.id}-details`, extension: "json" }, Buffer.from(`${JSON.stringify({
      niche: niche.id, created_at: new Date(client.now()).toISOString(), title: script.title, caption: script.caption, hashtags: script.hashtags,
      video: video.file_name, cover: cover.file_name, duration_seconds: round(durationSeconds), voice: { provider: voice.provider, voice: voice.voice, model: voice.model, speed_factor: round(speedFactor) },
      script,
    }, null, 2)}\n`));
    return { video, cover, details, durationSeconds, voiceSeconds, speedFactor, captionLines, voice, overlays: placedOverlays.map(({ clipName, at, start, position }) => ({ clip: clipName, at, start_seconds: round(start), position })) };
  });
}

/** Seconds a preview gives each word: a calm speaking pace, so the video is about as long as the real one would be. */
const PREVIEW_SECONDS_PER_WORD = 0.4;

/** A silent stand-in for the voice (no paid call): as long as the script would take to read. */
function previewVoice(spoken) {
  const words = spoken.split(/\s+/).filter(Boolean).length;
  const seconds = Math.max(1, words * PREVIEW_SECONDS_PER_WORD);
  return { wav: pcm16ToWav(Buffer.alloc(Math.round(seconds * PREVIEW_SAMPLE_RATE) * 2), PREVIEW_SAMPLE_RATE), provider: "preview", voice: "silent", model: "none" };
}

/** Word timing for a preview: the words spread evenly over the silent voice (no transcription call). */
function previewTranscript(spoken, seconds) {
  const tokens = spoken.split(/\s+/).filter(Boolean);
  const step = seconds / tokens.length;
  return { text: spoken, duration: seconds, words: tokens.map((token, index) => ({ word: token.replace(/[.,!?]+$/, ""), start: index * step, end: (index + 0.8) * step })) };
}

const PREVIEW_SAMPLE_RATE = 24000;

async function renderInto(client, naming, buildArguments, signal) {
  const staging = await client.fileAccess.createStagingOutput(naming);
  try {
    await runFfmpeg(client.runProcess, { command: client.settings.ffmpegCommand, args: buildArguments(staging.stagingPath), timeoutMs: client.settings.timeoutMs, signal, redactPaths: client.fileAccess.redactPaths });
    const produced = await client.fileAccess.checkOutputFile(staging.stagingPath);
    if (produced.size_bytes === 0) throw operationFailed("ffmpeg finished but wrote an empty file; it was removed");
    return describeOutputFile(await staging.publish(), produced.size_bytes);
  } catch (renderError) {
    await staging.discard();
    throw renderError;
  }
}

function round(value) {
  return Math.round(value * 100) / 100;
}
