/**
 * publish_video and check_publishing.
 *
 * publish_video posts a rendered video to the niche's platforms through the publisher: the platforms' own APIs
 * (the default, with tokens saved by social-publisher's connect command) or Composio (SHORT_VIDEO_PUBLISHER=composio). Until the
 * owner sets SHORT_VIDEO_PUBLISH_DRY_RUN=0 it is a dry run: it says what it would post and posts nothing. Private
 * (the default) means a private YouTube video and a TikTok inbox draft; Instagram has no private Reels, so it is
 * skipped unless the post is public. Agents (tools) need SHORT_VIDEO_TOOL_ALLOW_PUBLISH=1 and can never post
 * publicly; a workflow node can, when the owner sets visibility to public.
 *
 * One platform failing does not stop the others; each gets its own outcome.
 */
import { invalidInput, permissionDenied } from "../lib/errors.mjs";
import { PLATFORMS, VISIBILITIES } from "../lib/niche.mjs";
import { createDryRunPublisher } from "../lib/publishers/dry-run.mjs";
import { assertToolOptIn } from "../lib/agent-send-policy.mjs";
import { VARIABLES } from "../lib/settings.mjs";
import { NICHE_PARAMETER } from "./niches.mjs";

const HASHTAG = /^#?[\p{L}\p{N}_]{1,60}$/u;

const publishVideoOperation = {
  name: "publish_video",
  // run() checks this opt-in itself; named here for scripts/check-tool-effects.mjs (a send gate needs `send`).
  toolOptInEnv: VARIABLES.toolAllowPublish,
  title: "Publish the video",
  description: "Posts a video to the niche's platforms, private by default; a dry run until SHORT_VIDEO_PUBLISH_DRY_RUN=0. Agents: opt-in, private only",
  parameters: {
    type: "object",
    properties: {
      niche: NICHE_PARAMETER,
      video: { type: "string", description: "MP4 path from render_video" },
      video_title: { type: "string", minLength: 1, maxLength: 100 },
      caption: { type: "string", maxLength: 2000 },
      hashtags: { type: "array", items: { type: "string" } },
      platforms: { type: "array", items: { type: "string", enum: PLATFORMS } },
      visibility: { type: "string", enum: VISIBILITIES, description: "Default: the niche's (hashtags and platforms too)" },
    },
    required: ["niche", "video", "video_title"],
  },
  run: async ({ client, args, signal, source, environment }) => {
    assertToolOptIn({ source, environment }, "publish_video", VARIABLES.toolAllowPublish);
    const niche = await client.niches.load(args.niche);
    const visibility = args.visibility ?? niche.publish.visibility;
    if (source === "tool" && visibility === "public") throw permissionDenied("Agents can only publish privately; a public post needs a workflow step the owner set up");
    const platforms = args.platforms?.length ? [...new Set(args.platforms)] : niche.publish.platforms;
    const hashtags = readHashtags(args.hashtags, niche.publish.hashtags);
    const resolved = await client.fileAccess.resolveInputFile(args.video, { parameterName: "video", extensions: ["mp4"] });
    const video = { path: resolved.path, fileName: resolved.path.split(/[\\/]/).pop(), sizeBytes: resolved.sizeBytes };
    // The script, voice and graphics are made with AI: disclosed on TikTok (is_aigc) and YouTube (containsSyntheticMedia).
    const post = { title: args.video_title.trim(), caption: (args.caption ?? "").trim(), hashtags, visibility, youtubeCategoryId: niche.publish.youtube_category_id, aiGenerated: true, tiktokInteractions: [] };
    const dryRun = client.settings.publishDryRun;
    const publisher = dryRun ? createDryRunPublisher(client.settings) : await client.publisher();
    const results = [];
    for (const platform of platforms) {
      try {
        results.push(await publisher.publish({ platform, video, post, signal }));
      } catch (publishError) {
        // A refused Composio key stops every platform; a direct connection that expired affects only its own.
        if (publishError.kind === "cancelled" || (publishError.kind === "auth_error" && publisher.name === "composio")) throw publishError;
        results.push({ platform, status: "failed", visibility, id: null, url: null, note: publishError.message, error_kind: publishError.kind ?? "plugin_error" });
      }
    }
    const failed = results.filter((result) => result.status === "failed");
    return {
      data: {
        dry_run: dryRun,
        publisher: publisher.name,
        visibility,
        results,
        failed: failed.length,
        summary: results.map((result) => describeOutcome(result, niche.language)).join("\n"),
      },
    };
  },
};

const PLATFORM_NAMES = { youtube: "YouTube", tiktok: "TikTok", instagram: "Instagram" };
const OUTCOME_TEXTS = {
  en: {
    dry_run: () => "dry run, nothing was uploaded",
    skipped: () => "skipped: Instagram's API has no private or draft Reels",
    uploaded: (platform, note, result) => (platform !== "tiktok" ? "uploaded as a private video (YouTube Studio)"
      : result.privacy_level === "SELF_ONLY" ? "posted as \"only me\": nobody else sees it until you change it in the app" : "sent as a draft to your TikTok inbox; finish it in the app"),
    published: () => "posted publicly",
    failed: (platform, note) => `failed: ${note}`,
  },
  id: {
    dry_run: () => "simulasi, tidak ada yang diunggah",
    skipped: () => "dilewati: API Instagram tidak punya Reels privat atau draf",
    uploaded: (platform, note, result) => (platform !== "tiktok" ? "diunggah sebagai video privat (YouTube Studio)"
      : result.privacy_level === "SELF_ONLY" ? "diposting sebagai \"hanya saya\": tidak ada yang melihatnya sampai kamu mengubahnya di aplikasi" : "dikirim sebagai draf ke kotak masuk TikTok; selesaikan di aplikasi"),
    published: () => "diposting untuk umum",
    failed: (platform, note) => `gagal: ${note}`,
  },
};

/**
 * One line per platform for people, in the niche's language.
 *
 * @param result - A publisher outcome (object)
 * @param language - "id" or "en" (string)
 * @returns Text (string)
 */
export function describeOutcome(result, language) {
  const texts = OUTCOME_TEXTS[language] ?? OUTCOME_TEXTS.en;
  const describe = texts[result.status] ?? (() => result.note);
  return `${PLATFORM_NAMES[result.platform] ?? result.platform}: ${describe(result.platform, result.note, result)}${result.url ? ` ${result.url}` : ""}`;
}

function readHashtags(given, nicheHashtags) {
  const list = Array.isArray(given) && given.length > 0 ? given : nicheHashtags;
  const tags = [];
  for (const raw of list) {
    const tag = String(raw).trim();
    if (!HASHTAG.test(tag)) throw invalidInput(`${JSON.stringify(tag)} is not a hashtag (letters, digits and _ after #)`);
    tags.push(tag.startsWith("#") ? tag : `#${tag}`);
  }
  return [...new Set(tags)].slice(0, 15);
}

const checkPublishingOperation = {
  name: "check_publishing",
  title: "Check publishing",
  description: "Checks the publisher's connections (or Composio key, accounts and tools) without posting",
  parameters: { type: "object", properties: {} },
  run: async ({ client, signal }) => {
    const platforms = [...PLATFORMS];
    if (client.settings.publisher === "direct") {
      const report = await (await client.publisher()).check({ platforms, signal });
      const ready = report.every((entry) => entry.ready);
      const problem = report.filter((entry) => !entry.ready).map((entry) => `${entry.platform}: ${entry.problems.join("; ")}`).join("\n");
      return { data: { ready, dry_run: client.settings.publishDryRun, publisher: "direct", token_folder: client.settings.direct.tokenDirectory, platforms: report, problem } };
    }
    const hasKey = await client.hasCredential("composio");
    if (!hasKey) {
      return { data: { ready: false, dry_run: client.settings.publishDryRun, publisher: "composio", composio_key: false, platforms: [], problem: "No Composio key: set COMPOSIO_API_KEY or COMPOSIO_API_KEY_PATH. Until then publish_video can only do a dry run." } };
    }
    const publisher = await client.publisher();
    const report = await publisher.check({ platforms, signal });
    const ready = report.every((entry) => entry.ready);
    return { data: { ready, dry_run: client.settings.publishDryRun, publisher: "composio", composio_key: true, platforms: report, problem: ready ? "" : report.filter((entry) => !entry.ready).map((entry) => `${entry.platform}: ${entry.problems.join("; ")}`).join("\n") } };
  },
};

export const publishOperations = [publishVideoOperation, checkPublishingOperation];
