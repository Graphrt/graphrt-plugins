/**
 * Niches: what one channel is about and how its videos look and sound. A niche is configuration, never code: a JSON
 * file `<id>.json` in SHORT_VIDEO_NICHES_DIR (the owner's own), or one of the presets shipped in `niches/`.
 *
 *   { "id": "fakta-unik", "name": "Fakta Unik", "language": "id", "topic": "...", "tone": "...",
 *     "duration_seconds": 35,
 *     "visual": { "style": "pop", "palette": ["#0F172A", "#4C1D95", "#DB2777"], "accent": "#FACC15", "handle": "@akun" },
 *     "voice": { "provider": "openai", "voice": "coral", "style": "...", "speed": 1.05 },
 *     "publish": { "platforms": ["youtube", "tiktok", "instagram"], "visibility": "private", "hashtags": ["#fakta"] },
 *     "schedule": { "timezone": "Asia/Jakarta", "slots": ["mon 19:00", "thu 19:00"] } }
 *
 * Everything but `id`, `name` and `topic` has a default. Unknown keys are errors, so a typo never goes unnoticed.
 */
import { promises as defaultFileSystem } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findUnknownPlaceholders } from "./overlay-plan.mjs";
import { normaliseOverlays } from "./overlays.mjs";
import { invalidInput, notFound } from "./errors.mjs";
import { parseSchedule } from "./schedule.mjs";

export const NICHE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LANGUAGES = Object.freeze(["id", "en"]);
export const VISUAL_STYLES = Object.freeze(["pop", "clean"]);
export const VOICE_PROVIDERS = Object.freeze(["openai", "elevenlabs"]);
export const OPENAI_VOICES = Object.freeze(["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"]);
export const PLATFORMS = Object.freeze(["youtube", "tiktok", "instagram"]);
export const VISIBILITIES = Object.freeze(["private", "public"]);
export const MIN_SECONDS = 15;
export const MAX_SECONDS = 60;

const PRESET_DIRECTORY = fileURLToPath(new URL("../niches/", import.meta.url));
const MAX_NICHE_FILE_BYTES = 64 * 1024;
const MAX_NICHES = 200;
const COLOUR = /^#[0-9A-Fa-f]{6}$/;
const HASHTAG = /^#[\p{L}\p{N}_]{1,60}$/u;

const DEFAULT_VOICE = { id: { voice: "coral", style: "Bicara dalam bahasa Indonesia yang santai dan bersemangat, seperti kreator konten yang bercerita ke teman. Tempo agak cepat, jeda singkat antar kalimat." },
  en: { voice: "coral", style: "Speak like an upbeat short-video creator talking to a friend: lively, clear, slightly fast, short pauses between sentences." } };

/**
 * Checks a parsed niche file and fills in the defaults.
 *
 * @param raw - Parsed JSON (any)
 * @param source - Where it came from, for messages, e.g. "fakta-unik.json" (string)
 * @returns The complete niche (object)
 * @throws PluginError kind `invalid_input` - Naming every problem found
 */
export function normaliseNiche(raw, source) {
  const problems = [];
  const where = (field) => `${source}: ${field}`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw invalidInput(`${source}: a niche must be a JSON object`);
  rejectUnknownKeys(raw, ["id", "name", "language", "topic", "audience", "tone", "topic_ideas", "duration_seconds", "visual", "voice", "captions", "overlays", "publish", "schedule"], source, problems);
  const id = typeof raw.id === "string" && NICHE_ID_PATTERN.test(raw.id) ? raw.id : null;
  if (!id) problems.push(where("`id` must be lowercase letters, digits and - (at most 64)"));
  const name = readString(raw.name, where("`name`"), problems, { required: true, max: 80 });
  const language = raw.language ?? "id";
  if (!LANGUAGES.includes(language)) problems.push(where(`\`language\` must be one of ${LANGUAGES.join(", ")}`));
  const topic = readString(raw.topic, where("`topic`"), problems, { required: true, max: 500 });
  const audience = readString(raw.audience, where("`audience`"), problems, { max: 300 });
  const tone = readString(raw.tone, where("`tone`"), problems, { max: 300 });
  const topicIdeas = readStringList(raw.topic_ideas, where("`topic_ideas`"), problems, { maxItems: 100, maxLength: 200 });
  const durationSeconds = raw.duration_seconds ?? 35;
  if (!Number.isInteger(durationSeconds) || durationSeconds < MIN_SECONDS || durationSeconds > MAX_SECONDS) problems.push(where(`\`duration_seconds\` must be a whole number from ${MIN_SECONDS} to ${MAX_SECONDS}`));
  const visual = normaliseVisual(raw.visual ?? {}, where, problems);
  const voice = normaliseVoice(raw.voice ?? {}, language, where, problems);
  const captions = normaliseCaptions(raw.captions ?? {}, where, problems);
  const publish = normalisePublish(raw.publish ?? {}, where, problems);
  let overlays = [];
  try {
    overlays = normaliseOverlays(raw.overlays, where("`overlays`"));
    for (const [index, overlay] of overlays.entries()) {
      const unknown = overlay.scene ? findUnknownPlaceholders([overlay.scene.params, overlay.scene.colors]) : [];
      if (unknown.length > 0) throw invalidInput(where(`\`overlays\`[${index}].scene has unknown placeholders ${unknown.join(", ")}`));
    }
  } catch (overlayError) {
    problems.push(overlayError.message);
  }
  let schedule = null;
  if (raw.schedule !== undefined) {
    try {
      schedule = parseSchedule(raw.schedule);
    } catch (scheduleError) {
      problems.push(where(scheduleError.message));
    }
  }
  if (problems.length > 0) throw invalidInput(problems.join("; "));
  return { id, name, language, topic, audience, tone, topic_ideas: topicIdeas, duration_seconds: durationSeconds, visual, voice, captions, overlays, publish, schedule };
}

function normaliseVisual(raw, where, problems) {
  if (!isPlainObject(raw)) {
    problems.push(where("`visual` must be an object"));
    return {};
  }
  rejectUnknownKeys(raw, ["style", "palette", "accent", "text_color", "background", "handle"], where("visual"), problems);
  const style = raw.style ?? "pop";
  if (!VISUAL_STYLES.includes(style)) problems.push(where(`\`visual.style\` must be one of ${VISUAL_STYLES.join(", ")}`));
  const palette = raw.palette ?? ["#0F172A", "#312E81", "#7C3AED"];
  if (!Array.isArray(palette) || palette.length < 2 || palette.length > 4 || !palette.every((colour) => COLOUR.test(colour))) {
    problems.push(where("`visual.palette` must be 2 to 4 colours like #1E293B"));
  }
  const accent = raw.accent ?? "#FACC15";
  const textColor = raw.text_color ?? "#FFFFFF";
  for (const [field, colour] of [["accent", accent], ["text_color", textColor]]) if (!COLOUR.test(colour)) problems.push(where(`\`visual.${field}\` must be a colour like #FACC15`));
  const background = raw.background ?? "linear";
  if (!["linear", "radial", "circular", "spiral"].includes(background)) problems.push(where("`visual.background` must be linear, radial, circular or spiral"));
  const handle = readString(raw.handle, where("`visual.handle`"), problems, { max: 40 });
  return { style, palette, accent, text_color: textColor, background, handle };
}

function normaliseVoice(raw, language, where, problems) {
  if (!isPlainObject(raw)) {
    problems.push(where("`voice` must be an object"));
    return {};
  }
  rejectUnknownKeys(raw, ["provider", "voice", "style", "speed", "elevenlabs_voice_id", "elevenlabs_model"], where("voice"), problems);
  const provider = raw.provider ?? "openai";
  if (!VOICE_PROVIDERS.includes(provider)) problems.push(where(`\`voice.provider\` must be one of ${VOICE_PROVIDERS.join(", ")}`));
  const voice = raw.voice ?? DEFAULT_VOICE[language]?.voice ?? "coral";
  if (!OPENAI_VOICES.includes(voice)) problems.push(where(`\`voice.voice\` must be one of ${OPENAI_VOICES.join(", ")}`));
  const style = readString(raw.style, where("`voice.style`"), problems, { max: 600 }) ?? DEFAULT_VOICE[language]?.style ?? null;
  const speed = raw.speed ?? 1;
  if (typeof speed !== "number" || speed < 0.8 || speed > 1.3) problems.push(where("`voice.speed` must be a number from 0.8 to 1.3"));
  const elevenlabsVoiceId = raw.elevenlabs_voice_id ?? null;
  if (elevenlabsVoiceId !== null && !/^[A-Za-z0-9]{8,64}$/.test(elevenlabsVoiceId)) problems.push(where("`voice.elevenlabs_voice_id` must be an ElevenLabs voice id (letters and digits)"));
  if (provider === "elevenlabs" && elevenlabsVoiceId === null) problems.push(where("`voice.elevenlabs_voice_id` is needed when `voice.provider` is elevenlabs"));
  const elevenlabsModel = raw.elevenlabs_model ?? "eleven_multilingual_v2";
  if (!/^[a-z0-9_]{1,60}$/.test(elevenlabsModel)) problems.push(where("`voice.elevenlabs_model` must be a model id such as eleven_multilingual_v2"));
  return { provider, voice, style, speed, elevenlabs_voice_id: elevenlabsVoiceId, elevenlabs_model: elevenlabsModel };
}

function normaliseCaptions(raw, where, problems) {
  if (!isPlainObject(raw)) {
    problems.push(where("`captions` must be an object"));
    return {};
  }
  rejectUnknownKeys(raw, ["words_per_line", "uppercase"], where("captions"), problems);
  const wordsPerLine = raw.words_per_line ?? 3;
  if (!Number.isInteger(wordsPerLine) || wordsPerLine < 1 || wordsPerLine > 6) problems.push(where("`captions.words_per_line` must be a whole number from 1 to 6"));
  const uppercase = raw.uppercase ?? true;
  if (typeof uppercase !== "boolean") problems.push(where("`captions.uppercase` must be true or false"));
  return { words_per_line: wordsPerLine, uppercase };
}

function normalisePublish(raw, where, problems) {
  if (!isPlainObject(raw)) {
    problems.push(where("`publish` must be an object"));
    return {};
  }
  rejectUnknownKeys(raw, ["platforms", "visibility", "hashtags", "youtube_category_id"], where("publish"), problems);
  const platforms = raw.platforms ?? [...PLATFORMS];
  if (!Array.isArray(platforms) || platforms.length === 0 || !platforms.every((platform) => PLATFORMS.includes(platform)) || new Set(platforms).size !== platforms.length) {
    problems.push(where(`\`publish.platforms\` must list some of ${PLATFORMS.join(", ")}, each once`));
  }
  const visibility = raw.visibility ?? "private";
  if (!VISIBILITIES.includes(visibility)) problems.push(where("`publish.visibility` must be private or public"));
  const hashtags = readStringList(raw.hashtags, where("`publish.hashtags`"), problems, { maxItems: 15, maxLength: 61 });
  if (!hashtags.every((tag) => HASHTAG.test(tag))) problems.push(where("`publish.hashtags` must look like #word (letters, digits, _)"));
  const categoryId = raw.youtube_category_id ?? "22";
  if (typeof categoryId !== "string" || !/^\d{1,3}$/.test(categoryId)) problems.push(where("`publish.youtube_category_id` must be a YouTube category number as text, e.g. \"27\""));
  return { platforms, visibility, hashtags, youtube_category_id: categoryId };
}

function rejectUnknownKeys(raw, knownKeys, where, problems) {
  for (const key of Object.keys(raw)) if (!knownKeys.includes(key)) problems.push(`${where}: unknown field \`${key}\``);
}

function readString(value, where, problems, { required = false, max }) {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    if (required) problems.push(`${where} is required`);
    return null;
  }
  if (typeof value !== "string") {
    problems.push(`${where} must be text`);
    return null;
  }
  if ([...value].length > max) problems.push(`${where} is longer than ${max} characters`);
  return value.trim();
}

function readStringList(value, where, problems, { maxItems, maxLength }) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems || !value.every((item) => typeof item === "string" && item.trim() && [...item].length <= maxLength)) {
    problems.push(`${where} must be a list of at most ${maxItems} texts of at most ${maxLength} characters`);
    return [];
  }
  return value.map((item) => item.trim());
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Creates the niche store: the owner's folder first, then the presets.
 *
 * @param nichesDirectory - SHORT_VIDEO_NICHES_DIR, or null (string | null)
 * @param dependencies - `{fileSystem, presetDirectory}` overrides for tests (object, optional)
 * @returns `{load, list}` (object)
 */
export function createNicheStore(nichesDirectory, { fileSystem = defaultFileSystem, presetDirectory = PRESET_DIRECTORY } = {}) {
  const sources = [...(nichesDirectory ? [{ directory: nichesDirectory, origin: "owner" }] : []), { directory: presetDirectory, origin: "preset" }];
  return {
    load: async (nicheId) => {
      if (typeof nicheId !== "string" || !NICHE_ID_PATTERN.test(nicheId)) throw invalidInput("`niche` must be a niche id: lowercase letters, digits and -");
      for (const source of sources) {
        const niche = await readNicheFile(fileSystem, source, `${nicheId}.json`);
        if (niche) {
          if (niche.id !== nicheId) throw invalidInput(`${nicheId}.json: its \`id\` is ${JSON.stringify(niche.id)}; the file name and the id must match`);
          return { ...niche, origin: source.origin };
        }
      }
      throw notFound(`No niche called ${JSON.stringify(nicheId)}; get_niche without a niche lists them`);
    },
    list: async () => {
      const seen = new Map();
      for (const source of sources) {
        for (const fileName of await listJsonFiles(fileSystem, source.directory)) {
          const nicheId = fileName.slice(0, -".json".length);
          if (seen.has(nicheId) || !NICHE_ID_PATTERN.test(nicheId)) continue;
          try {
            const niche = await readNicheFile(fileSystem, source, fileName);
            if (niche) seen.set(nicheId, { ...niche, id: nicheId, origin: source.origin, problem: niche.id === nicheId ? null : `its id is ${JSON.stringify(niche.id)}; the file name and the id must match` });
          } catch (nicheError) {
            seen.set(nicheId, { id: nicheId, origin: source.origin, problem: nicheError.message });
          }
        }
      }
      return [...seen.values()];
    },
    ownerDirectory: nichesDirectory,
  };
}

async function listJsonFiles(fileSystem, directory) {
  let entries;
  try {
    entries = await fileSystem.readdir(directory, { withFileTypes: true });
  } catch (listError) {
    if (listError.code === "ENOENT") return [];
    throw invalidInput(`The niche folder cannot be read (${listError.code ?? "error"})`);
  }
  // Links are listed too, so that readNicheFile can say why they are refused.
  return entries.filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".json")).map((entry) => entry.name).sort().slice(0, MAX_NICHES);
}

async function readNicheFile(fileSystem, source, fileName) {
  const filePath = join(source.directory, fileName);
  let stats;
  try {
    // lstat: a link in the niche folder is not followed out of it.
    stats = await fileSystem.lstat(filePath);
  } catch (statError) {
    if (statError.code === "ENOENT" || statError.code === "ENOTDIR") return null;
    throw statError;
  }
  if (!stats.isFile()) throw invalidInput(`${fileName}: must be a plain file (no link, folder or device)`);
  if (stats.size > MAX_NICHE_FILE_BYTES) throw invalidInput(`${fileName}: larger than ${MAX_NICHE_FILE_BYTES} bytes`);
  const text = await fileSystem.readFile(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (parseError) {
    throw invalidInput(`${fileName}: not valid JSON (${parseError.message})`);
  }
  return normaliseNiche(parsed, fileName);
}
