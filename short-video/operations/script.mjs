/**
 * generate_script: one script from the niche (and an optional topic) with an OpenAI model. Billed: never retried.
 */
import { promises as fileSystem } from "node:fs";
import { join } from "node:path";
import { buildScriptPrompt, countWords, normaliseScript, SCRIPT_SCHEMA, spokenText } from "../lib/script.mjs";
import { NICHE_PARAMETER } from "./niches.mjs";

const WORDS_PER_SECOND = { id: 2.3, en: 2.6 };
const HISTORY_SIZE = 20;
const MAX_DETAILS_BYTES = 256 * 1024;

const generateScriptOperation = {
  name: "generate_script",
  title: "Write a video script",
  description: "Writes a video script for a niche with OpenAI (paid, ~US$0.002)",
  parameters: {
    type: "object",
    properties: {
      niche: NICHE_PARAMETER,
      topic: { type: "string", maxLength: 300, description: "Empty: picked from the niche" },
    },
    required: ["niche"],
  },
  run: async ({ client, args, signal }) => {
    const niche = await client.niches.load(args.niche);
    const topic = typeof args.topic === "string" ? args.topic.trim() : "";
    const avoidTitles = await readRecentTitles(client.settings.files.outputDirectory, niche.id);
    const prompt = buildScriptPrompt(niche, { topic, avoidTitles });
    const openai = await client.openai();
    const answer = await openai.generateJson({
      model: client.settings.scriptModel, instructions: prompt.instructions, input: prompt.input, schemaName: "short_video_script", schema: SCRIPT_SCHEMA, signal,
    });
    const script = normaliseScript(answer.value);
    script.hashtags = mergeHashtags(niche.publish.hashtags, script.hashtags);
    const words = countWords(spokenText(script));
    return {
      data: {
        niche: niche.id,
        script,
        spoken_words: words,
        estimated_seconds: Math.round(words / WORDS_PER_SECOND[niche.language]),
        summary: summariseScript(script),
        model: client.settings.scriptModel,
        usage: answer.usage,
      },
    };
  },
};

/**
 * The script as plain lines, for an approval step.
 *
 * @param script - Normalised script (object)
 * @returns Text (string)
 */
export function summariseScript(script) {
  return [
    `${script.title}`,
    `Hook: ${script.hook}`,
    ...script.scenes.map((scene, index) => `${index + 1}. [${scene.headline}] ${scene.narration}`),
    script.call_to_action ? `CTA: ${script.call_to_action}` : null,
    script.caption ? `Caption: ${script.caption}` : null,
    script.hashtags.length > 0 ? script.hashtags.join(" ") : null,
  ].filter(Boolean).join("\n");
}

/**
 * The niche's hashtags first, then the model's, each once whatever its letter case, at most 15.
 *
 * @param nicheHashtags - From the niche (string[])
 * @param scriptHashtags - From the model (string[])
 * @returns Hashtags (string[])
 */
export function mergeHashtags(nicheHashtags, scriptHashtags) {
  const seen = new Set();
  const merged = [];
  for (const tag of [...nicheHashtags, ...scriptHashtags]) {
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(tag);
  }
  return merged.slice(0, 15);
}

// The titles of this niche's last videos, from the details files render_video writes. Unreadable files are skipped.
async function readRecentTitles(outputDirectory, nicheId) {
  if (!outputDirectory) return [];
  let names;
  try {
    names = await fileSystem.readdir(outputDirectory);
  } catch {
    return [];
  }
  const prefix = `${nicheId}-details-`;
  const recent = names.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).sort().slice(-HISTORY_SIZE);
  const titles = [];
  for (const name of recent) {
    try {
      const filePath = join(outputDirectory, name);
      const stats = await fileSystem.lstat(filePath);
      if (!stats.isFile() || stats.size > MAX_DETAILS_BYTES) continue;
      const details = JSON.parse(await fileSystem.readFile(filePath, "utf8"));
      if (typeof details?.title === "string" && details.title.trim()) titles.push(details.title.trim().slice(0, 120));
    } catch {
      // A damaged or foreign file only means one title fewer to avoid.
    }
  }
  return titles.reverse();
}

export const scriptOperations = [generateScriptOperation];
