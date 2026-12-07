/**
 * publish_video and check_publishing.
 *
 * publish_video posts one MP4 to the chosen platforms through their official APIs. Until the owner sets
 * SOCIAL_PUBLISHER_DRY_RUN=0 it is a dry run: it lists the requests it would send and sends none. Private (the
 * default) means a private YouTube video and a TikTok inbox draft (or an "only me" post with
 * SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE=self_only); Instagram has no private Reels, so it is skipped unless the post
 * is public. Agents (tools) need SOCIAL_PUBLISHER_TOOL_ALLOW_PUBLISH=1 and can never post publicly; a workflow
 * node can, when the owner sets visibility to public. One platform failing does not stop the others.
 */
import { invalidInput, permissionDenied } from "../lib/errors.mjs";
import { assertToolOptIn } from "../lib/agent-send-policy.mjs";
import { VARIABLES } from "../lib/settings.mjs";
import { describePrivateMeans, planDirectPublish } from "../lib/social-publisher.mjs";
import { PLATFORM_NAMES, SOCIAL_PLATFORMS, SOCIAL_VISIBILITIES, TIKTOK_INTERACTIONS } from "../lib/social-post.mjs";

const HASHTAG = /^#?[\p{L}\p{N}_]{1,60}$/u;
const MAX_HASHTAGS = 15;

const publishVideoOperation = {
  name: "publish_video",
  // run() checks this opt-in itself; named here for scripts/check-tool-effects.mjs (a send gate needs `send`).
  toolOptInEnv: VARIABLES.toolAllowPublish,
  title: "Publish a video",
  description: "Posts an MP4 to YouTube, TikTok and/or Instagram via their APIs, private by default; a dry run until SOCIAL_PUBLISHER_DRY_RUN=0. Agents: opt-in, private only",
  parameters: {
    type: "object",
    properties: {
      video: { type: "string", description: "MP4 path in SOCIAL_PUBLISHER_INPUT_DIRS" },
      video_title: { type: "string", minLength: 1, maxLength: 100 },
      caption: { type: "string", maxLength: 2000 },
      hashtags: { type: "array", items: { type: "string" } },
      platforms: { type: "array", items: { type: "string", enum: SOCIAL_PLATFORMS }, description: "Default: all three" },
      visibility: { type: "string", enum: SOCIAL_VISIBILITIES, description: "Default private" },
      youtube_category_id: { type: "string", pattern: "^[0-9]{1,3}$", description: "Default 22 (People & Blogs)" },
      ai_generated: { type: "boolean", description: "Made with AI: disclosed on TikTok and YouTube" },
      tiktok_interactions: { type: "array", items: { type: "string", enum: TIKTOK_INTERACTIONS }, description: "Allowed on TikTok direct posts; none by default" },
    },
    required: ["video", "video_title"],
  },
  run: async ({ client, args, signal, source, environment }) => {
    assertToolOptIn({ source, environment }, "publish_video", VARIABLES.toolAllowPublish);
    const visibility = args.visibility ?? "private";
    if (source === "tool" && visibility === "public") throw permissionDenied("Agents can only publish privately; a public post needs a workflow step the owner set up");
    const platforms = args.platforms?.length ? [...new Set(args.platforms)] : [...SOCIAL_PLATFORMS];
    const resolved = await client.fileAccess.resolveInputFile(args.video, { parameterName: "video", extensions: ["mp4"] });
    const video = { path: resolved.path, fileName: resolved.path.split(/[\\/]/).pop(), sizeBytes: resolved.sizeBytes };
    const title = args.video_title.trim();
    if (!title) throw invalidInput("`video_title` must not be blank");
    const post = {
      title,
      caption: (args.caption ?? "").trim(),
      hashtags: readHashtags(args.hashtags),
      visibility,
      youtubeCategoryId: args.youtube_category_id ?? "22",
      aiGenerated: args.ai_generated === true,
      tiktokInteractions: [...new Set(args.tiktok_interactions ?? [])],
    };
    const settings = client.settings;
    if (settings.dryRun) {
      return { data: { dry_run: true, publisher: "dry_run", visibility, results: platforms.map((platform) => dryRunOutcome(platform, post, video, settings.direct)), failed: 0 } };
    }
    const publisher = client.publisher();
    const results = [];
    for (const platform of platforms) {
      try {
        results.push(await publisher.publish({ platform, video, post, signal }));
      } catch (publishError) {
        if (publishError.kind === "cancelled") throw publishError;
        results.push({ platform, status: "failed", visibility, id: null, url: null, note: publishError.message, error_kind: publishError.kind ?? "plugin_error" });
      }
    }
    const failed = results.filter((result) => result.status === "failed").length;
    return { data: { dry_run: false, publisher: publisher.name, visibility, results, failed, summary: results.map(describeOutcome).join("\n") } };
  },
};

function dryRunOutcome(platform, post, video, directSettings) {
  const plan = planDirectPublish(platform, post, video, directSettings);
  if (plan.skipped) return { platform, status: "skipped", visibility: post.visibility, id: null, url: null, note: plan.skipped };
  return {
    platform, status: "dry_run", visibility: post.visibility, id: null, url: null,
    note: `dry run: nothing was uploaded or posted (set SOCIAL_PUBLISHER_DRY_RUN=0 to publish). Private here means: ${describePrivateMeans(directSettings)[platform]}`,
    would_send: plan.requests,
  };
}

/**
 * One line per platform for people.
 *
 * @param result - A publisher outcome (object)
 * @returns Text (string)
 */
export function describeOutcome(result) {
  return `${PLATFORM_NAMES[result.platform] ?? result.platform}: ${result.status === "failed" ? `failed: ${result.note}` : result.note}${result.url ? ` ${result.url}` : ""}`;
}

function readHashtags(given) {
  const tags = [];
  for (const raw of Array.isArray(given) ? given : []) {
    const tag = String(raw).trim();
    if (!HASHTAG.test(tag)) throw invalidInput(`${JSON.stringify(tag)} is not a hashtag (letters, digits and _ after #)`);
    tags.push(tag.startsWith("#") ? tag : `#${tag}`);
  }
  return [...new Set(tags)].slice(0, MAX_HASHTAGS);
}

const checkPublishingOperation = {
  name: "check_publishing",
  title: "Check publishing",
  description: "Verifies each platform connection (token, refresh, account, limits) without posting",
  parameters: {
    type: "object",
    properties: { platforms: { type: "array", items: { type: "string", enum: SOCIAL_PLATFORMS }, description: "Default: all three" } },
  },
  run: async ({ client, args, signal }) => {
    const platforms = args.platforms?.length ? [...new Set(args.platforms)] : [...SOCIAL_PLATFORMS];
    const report = await client.publisher().check({ platforms, signal });
    const ready = report.every((entry) => entry.ready);
    const problem = report.filter((entry) => !entry.ready).map((entry) => `${PLATFORM_NAMES[entry.platform]}: ${entry.problems.join("; ")}`).join("\n");
    return { data: { ready, dry_run: client.settings.dryRun, token_folder: client.settings.direct.tokenDirectory, platforms: report, problem } };
  },
};

export const publishOperations = [publishVideoOperation, checkPublishingOperation];
