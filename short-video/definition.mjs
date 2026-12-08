/**
 * short-video plugin definition: one niche topic in, one short vertical video (9:16, 15-60 s) out, posted to
 * YouTube Shorts, TikTok and Instagram Reels.
 *
 *   generate_script  OpenAI model writes hook, scenes, call to action, caption and hashtags (paid)
 *   render_video     voice (OpenAI gpt-4o-mini-tts or ElevenLabs), Whisper word timestamps, motion graphics drawn
 *                    by ffmpeg + libass in the niche's colours, optional overlay clips with alpha (e.g. three-render 3D
 *                    layers) from the niche or the call, captions burned in, H.264 + AAC 1080x1920 (paid voice)
 *   publish_video    Composio upload tools behind a small publisher interface; private/draft by default and a dry
 *                    run until the owner turns publishing on
 *
 * A niche (topic, look, voice, language, platforms, posting schedule) is a JSON file, never code. The `post_time`
 * trigger fires at the niche's posting slots; the shipped agents ask before anything is made or posted.
 */
import { createShortVideoClient } from "./lib/client.mjs";
import { ALL_VARIABLES, CALL_TIMEOUT_MS } from "./lib/settings.mjs";
import { nicheOperations } from "./operations/niches.mjs";
import { scriptOperations } from "./operations/script.mjs";
import { videoOperations } from "./operations/video.mjs";
import { publishOperations } from "./operations/publish.mjs";
import { scheduleOperations } from "./operations/schedule.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{fetchImpl, runProcess, readFile, fileAccessDependencies, nicheStoreDependencies, now, sleep}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  return {
    name: "short-video",
    version: "0.3.2-experimental.1",
    description: "Short vertical videos from a niche: script, voice, captions, motion graphics; private posts to Shorts, TikTok and Reels",
    extraEnv: ALL_VARIABLES,
    // Three services with their own keys (OpenAI, ElevenLabs, Composio), all from the environment: no node token.
    noCredentials: true,
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 2 },
    triggers: [
      {
        id: "post_time",
        title: "When it is time to post",
        description: "A posting slot of one of your niches has come.",
        watch: "wait_for_post_time",
        config: { timeout_seconds: 240 },
        outputs: [
          { name: "niche", type: "string" },
          { name: "slot_at", type: "string" },
          { name: "slot_text", type: "string" },
          { name: "topic", type: "string" },
        ],
      },
    ],
    createClient: ({ environment, fetchImpl }) => createShortVideoClient(environment, { ...dependencies, fetchImpl: dependencies.fetchImpl ?? fetchImpl }),
    operations: [...nicheOperations, ...scriptOperations, ...videoOperations, ...publishOperations, ...scheduleOperations],
  };
}

const basePluginDefinition = createPluginDefinition();

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["get_niche", "check_publishing", "plan_overlays"],
  write: ["generate_script", "render_video"],
  send: ["publish_video"],
});
