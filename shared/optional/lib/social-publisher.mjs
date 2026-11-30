/**
 * The direct social publisher: posts to YouTube, TikTok and Instagram through their own official APIs with the
 * tokens the connect command saved (see social-token-store.mjs), no third party in between.
 *
 * It has the publisher shape the short-video plugin uses for every provider:
 *   { name, publish({platform, video, post, signal}) -> outcome, check({platforms, signal}) -> report[] }
 * where `video` is `{path, fileName, sizeBytes}`, `post` is described in social-post.mjs and an outcome is
 * `{platform, status, visibility, id, url, note}` with status uploaded (private or draft, nothing public),
 * published (public) or skipped. `planDirectPublish` is what a dry run shows instead.
 */
import * as defaultFileSystem from "node:fs/promises";
import { readText } from "./environment-readers.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { sleepUnlessCancelled } from "./shared/sleep.mjs";
import { createTokenSource } from "./social-credentials.mjs";
import { checkInstagram, planInstagram, publishInstagram } from "./social-instagram.mjs";
import { OAUTH_VARIABLES, readGraphVersion } from "./social-oauth.mjs";
import { PRIVATE_MEANS } from "./social-post.mjs";
import { checkTikTok, planTikTok, publishTikTok, TIKTOK_PRIVATE_MODES } from "./social-tiktok.mjs";
import { createTokenStore, resolveTokenDirectory, TOKEN_DIRECTORY_VARIABLE } from "./social-token-store.mjs";
import { checkYouTube, planYouTube, publishYouTube } from "./social-youtube.mjs";

export const TIKTOK_PRIVATE_MODE_VARIABLE = "SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE";

/** The variables a plugin that publishes directly reads at publish time (not the connect-only Meta app ones). */
export const DIRECT_PUBLISHING_VARIABLES = Object.freeze([
  TOKEN_DIRECTORY_VARIABLE,
  OAUTH_VARIABLES.googleClientFile,
  OAUTH_VARIABLES.tiktokClientKey,
  OAUTH_VARIABLES.tiktokClientSecret,
  OAUTH_VARIABLES.tiktokClientSecretPath,
  TIKTOK_PRIVATE_MODE_VARIABLE,
  OAUTH_VARIABLES.metaGraphVersion,
]);

/**
 * Reads the direct publisher's settings (no credentials).
 *
 * @param environment - Environment variables (object)
 * @returns `{tokenDirectory, graphVersion, tiktokPrivateMode}` (object)
 * @throws PluginError kind `invalid_input` - When a variable is invalid
 */
export function readDirectPublishingSettings(environment = {}) {
  const tiktokPrivateMode = readText(environment, TIKTOK_PRIVATE_MODE_VARIABLE) ?? "draft";
  if (!TIKTOK_PRIVATE_MODES.includes(tiktokPrivateMode)) throw new PluginError(`${TIKTOK_PRIVATE_MODE_VARIABLE} must be one of ${TIKTOK_PRIVATE_MODES.join(", ")}`, { kind: "invalid_input" });
  return { tokenDirectory: resolveTokenDirectory(environment), graphVersion: readGraphVersion(environment), tiktokPrivateMode };
}

/**
 * The requests publishing one video would send, for a dry run. Sends nothing.
 *
 * @param platform - youtube, tiktok or instagram (string)
 * @param post - Post (object)
 * @param video - `{fileName, sizeBytes}` (object)
 * @param settings - From readDirectPublishingSettings (object)
 * @returns `{skipped: note}` or `{requests: [{method, url, body}]}` (object)
 */
export function planDirectPublish(platform, post, video, settings) {
  if (platform === "youtube") return planYouTube(post, video);
  if (platform === "tiktok") return planTikTok(post, video, { privateMode: settings.tiktokPrivateMode });
  if (platform === "instagram") return planInstagram(post, video, { graphVersion: settings.graphVersion });
  throw new PluginError(`Unknown platform ${JSON.stringify(platform)}`, { kind: "invalid_input" });
}

/**
 * What "private" means on each platform with these settings.
 *
 * @param settings - From readDirectPublishingSettings (object)
 * @returns `{youtube, tiktok, instagram}` texts (object)
 */
export function describePrivateMeans(settings) {
  return {
    ...PRIVATE_MEANS,
    tiktok: settings.tiktokPrivateMode === "self_only" ? "posted as \"only me\" (SELF_ONLY): nobody else sees it until you change it in the app" : PRIVATE_MEANS.tiktok,
  };
}

/**
 * Creates the direct publisher.
 *
 * @param options - `{environment, fetchImpl, sleep, now, readFile, fileSystem, platform}`; all but environment are
 *   test overrides (object)
 * @returns `{name: "direct", settings, publish, check}` (object)
 */
export function createDirectPublisher({ environment = {}, fetchImpl, sleep, now = Date.now, readFile, fileSystem = defaultFileSystem, platform = process.platform }) {
  const settings = readDirectPublishingSettings(environment);
  const sleepFunction = sleep ?? ((milliseconds, signal) => sleepUnlessCancelled(milliseconds, signal, "Publishing was cancelled"));
  const store = createTokenStore({ directory: settings.tokenDirectory, fileSystem, platform, sleep: sleepFunction, now });
  const fetchFunction = fetchImpl ?? ((...fetchArguments) => globalThis.fetch(...fetchArguments));
  const context = {
    tokens: createTokenSource({ store, environment, fetchImpl: fetchFunction, readFile, now }),
    fetchImpl: fetchFunction, sleep: sleepFunction, now, fileSystem,
  };
  return {
    name: "direct",
    settings,
    publish: ({ platform: target, video, post, signal }) => {
      if (target === "youtube") return publishYouTube(context, { video, post, signal });
      if (target === "tiktok") return publishTikTok(context, { video, post, signal, privateMode: settings.tiktokPrivateMode });
      if (target === "instagram") return publishInstagram(context, { video, post, signal, graphVersion: settings.graphVersion });
      throw new PluginError(`Unknown platform ${JSON.stringify(target)}`, { kind: "invalid_input" });
    },
    check: ({ platforms, signal }) => checkPlatforms(context, settings, store, platforms, signal),
  };
}

async function checkPlatforms(context, settings, store, platforms, signal) {
  const privateMeans = describePrivateMeans(settings);
  const report = [];
  for (const platform of platforms) {
    const entry = { platform, connected: false, ready: false, account: null, problems: [], notes: [], private_means: privateMeans[platform] };
    try {
      const record = await store.read(platform);
      if (!record) {
        entry.problems.push(`not connected: run the connect command for ${platform} (docs/owner-setup.md)`);
        report.push(entry);
        continue;
      }
      entry.connected = true;
      entry.connected_at = record.connected_at ?? null;
      const result = platform === "youtube"
        ? await checkYouTube(context, signal)
        : platform === "tiktok"
          ? await checkTikTok(context, signal, { privateMode: settings.tiktokPrivateMode })
          : await checkInstagram(context, signal, { graphVersion: settings.graphVersion });
      Object.assign(entry, { account: result.account, problems: result.problems, notes: result.notes, ...(result.privacy_level_options ? { privacy_level_options: result.privacy_level_options } : {}) });
    } catch (checkError) {
      if (checkError.kind === "cancelled") throw checkError;
      entry.problems.push(checkError.message);
      entry.error_kind = checkError.kind ?? "plugin_error";
    }
    entry.ready = entry.connected && entry.problems.length === 0;
    report.push(entry);
  }
  return report;
}
