/**
 * The script of one short video: what the model is asked for, the strict JSON schema it must fill, and the check
 * every script passes before it is voiced (also one a person edited or a workflow built by hand).
 *
 * A script is a hook (the first spoken line, also the opening title), 2 to 8 scenes (narration, an on-screen
 * headline and a keyword), a call to action (the end card), and the post's caption and hashtags.
 */
import { invalidInput } from "./errors.mjs";

const WORDS_PER_SECOND = { id: 2.3, en: 2.6 };
const LANGUAGE_NAMES = { id: "Indonesian (Bahasa Indonesia, natural everyday spoken style)", en: "English" };
export const SCRIPT_LIMITS = Object.freeze({
  minScenes: 2, maxScenes: 8, title: 100, hook: 200, narration: 400, headline: 60, keyword: 30, callToAction: 160,
  caption: 1500, hashtags: 15, hashtag: 60, totalNarration: 1400,
});

/** The JSON schema the model fills (strict mode: every field required, nothing extra). */
export const SCRIPT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string", description: "Video title, at most 70 characters, no hashtags" },
    hook: { type: "string", description: "First spoken sentence that makes people stay; short and surprising" },
    scenes: {
      type: "array",
      description: "The body of the video, in order",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          narration: { type: "string", description: "What the voice says in this scene: one to three short sentences" },
          headline: { type: "string", description: "Big on-screen text for this scene, at most 5 words" },
          keyword: { type: "string", description: "One or two words that sum up the scene, shown as a label" },
        },
        required: ["narration", "headline", "keyword"],
      },
    },
    call_to_action: { type: "string", description: "Last spoken sentence: a short call to follow or comment" },
    caption: { type: "string", description: "Post caption for the platforms: one or two sentences, no hashtags" },
    hashtags: { type: "array", items: { type: "string" }, description: "3 to 6 relevant hashtags, each starting with #" },
  },
  required: ["title", "hook", "scenes", "call_to_action", "caption", "hashtags"],
});

/**
 * Builds the instructions and the request for the model.
 *
 * @param niche - Normalised niche (object)
 * @param request - `{topic, avoidTitles}`: the topic for this video (may be empty: the model picks one inside the
 *   niche) and recent titles not to repeat (object)
 * @returns `{instructions, input, targetWords, sceneCount}` (object)
 */
export function buildScriptPrompt(niche, { topic, avoidTitles = [] }) {
  const targetSeconds = niche.duration_seconds;
  const targetWords = Math.round(targetSeconds * WORDS_PER_SECOND[niche.language]);
  const sceneCount = Math.min(6, Math.max(3, Math.round(targetSeconds / 9)));
  const instructions = [
    `You write scripts for vertical short videos (YouTube Shorts, TikTok, Instagram Reels) for the channel "${niche.name}".`,
    `Write everything in ${LANGUAGE_NAMES[niche.language]}.`,
    `The whole spoken text (hook + all scene narrations + call to action) must be ${Math.round(targetWords * 0.9)} to ${Math.round(targetWords * 1.1)} words, so the video lasts about ${targetSeconds} seconds. Count the words before you answer; a shorter script makes a video that is too short.`,
    `Use ${sceneCount} scenes of about ${Math.round((targetWords * 0.8) / sceneCount)} spoken words each. Short sentences that sound natural when spoken aloud. No emojis, no stage directions, no markdown, no hashtags in spoken text.`,
    "Only state facts that are well established. Do not invent statistics, quotes, studies or dates; when unsure, say it more generally.",
    "Write numbers the way they are spoken when that helps a voice read them.",
    niche.tone ? `Tone: ${niche.tone}.` : null,
    niche.audience ? `Audience: ${niche.audience}.` : null,
  ].filter(Boolean).join("\n");
  const ideas = niche.topic_ideas.length > 0 ? `\nIdeas the owner likes (pick one only if no topic is given): ${niche.topic_ideas.join("; ")}` : "";
  const avoid = avoidTitles.length > 0 ? `\nDo not repeat these recent videos: ${avoidTitles.slice(0, 30).join("; ")}` : "";
  const topicLine = topic ? `Topic of this video: ${topic}` : "No topic is given: choose one fresh, specific angle inside the channel's subject.";
  const input = `Channel subject: ${niche.topic}\n${topicLine}${ideas}${avoid}`;
  return { instructions, input, targetWords, sceneCount };
}

/**
 * Checks a script and trims its text.
 *
 * @param raw - A script object (any; a JSON string is parsed)
 * @returns The script (object)
 * @throws PluginError kind `invalid_input` - Naming every problem
 */
export function normaliseScript(raw) {
  let script = raw;
  if (typeof raw === "string") {
    try {
      script = JSON.parse(raw);
    } catch {
      throw invalidInput("`script` must be the script object from generate_script (or its JSON text)");
    }
  }
  if (script === null || typeof script !== "object" || Array.isArray(script)) throw invalidInput("`script` must be the script object from generate_script");
  const problems = [];
  const text = (value, field, max, { required = true } = {}) => {
    if (typeof value !== "string" || value.trim() === "") {
      if (required) problems.push(`\`${field}\` is required`);
      return "";
    }
    const trimmed = value.replace(/\s+/g, " ").trim();
    if ([...trimmed].length > max) problems.push(`\`${field}\` is longer than ${max} characters`);
    return trimmed;
  };
  const title = text(script.title, "title", SCRIPT_LIMITS.title);
  const hook = text(script.hook, "hook", SCRIPT_LIMITS.hook);
  const scenesRaw = Array.isArray(script.scenes) ? script.scenes : [];
  if (scenesRaw.length < SCRIPT_LIMITS.minScenes || scenesRaw.length > SCRIPT_LIMITS.maxScenes) problems.push(`\`scenes\` must have ${SCRIPT_LIMITS.minScenes} to ${SCRIPT_LIMITS.maxScenes} scenes`);
  const scenes = scenesRaw.slice(0, SCRIPT_LIMITS.maxScenes).map((scene, index) => ({
    narration: text(scene?.narration, `scenes[${index}].narration`, SCRIPT_LIMITS.narration),
    headline: text(scene?.headline, `scenes[${index}].headline`, SCRIPT_LIMITS.headline),
    keyword: text(scene?.keyword, `scenes[${index}].keyword`, SCRIPT_LIMITS.keyword, { required: false }),
  }));
  const callToAction = text(script.call_to_action, "call_to_action", SCRIPT_LIMITS.callToAction, { required: false });
  const caption = text(script.caption, "caption", SCRIPT_LIMITS.caption, { required: false });
  const hashtagsRaw = Array.isArray(script.hashtags) ? script.hashtags : [];
  const hashtags = [...new Set(hashtagsRaw
    .filter((tag) => typeof tag === "string")
    .map((tag) => `#${tag.trim().replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "")}`)
    .filter((tag) => tag.length > 1 && tag.length <= SCRIPT_LIMITS.hashtag + 1))].slice(0, SCRIPT_LIMITS.hashtags);
  const normalised = { title, hook, scenes, call_to_action: callToAction, caption, hashtags };
  const spoken = spokenText(normalised);
  if ([...spoken].length > SCRIPT_LIMITS.totalNarration) problems.push(`the spoken text is longer than ${SCRIPT_LIMITS.totalNarration} characters; a short video needs a shorter script`);
  if (problems.length > 0) throw invalidInput(`The script is not usable: ${problems.join("; ")}`);
  return normalised;
}

/**
 * The text the voice reads: hook, scenes, call to action.
 *
 * @param script - Normalised script (object)
 * @returns Text (string)
 */
export function spokenText(script) {
  return [script.hook, ...script.scenes.map((scene) => scene.narration), script.call_to_action].filter(Boolean).join(" ");
}

/**
 * Counts the words of a text.
 *
 * @param text - Text (string)
 * @returns Word count (number)
 */
export function countWords(text) {
  return text.split(/\s+/).filter(Boolean).length;
}
