/**
 * What each platform needs from a publisher, independent of how it is reached: the platforms' own APIs (the
 * direct publisher, lib/social-publisher.mjs, the default) or Composio (lib/publishers/composio.mjs). The rules
 * and the post text live in lib/social-post.mjs, shared with the social-publisher plugin; this file keeps the
 * names short-video's code imports.
 *
 * A publisher is an object
 *   { name, publish({ platform, video, post, signal }) -> outcome, check({ platforms, signal }) -> report }
 * where `video` is `{path, fileName, sizeBytes}`, `post` is `{title, caption, hashtags, visibility, youtubeCategoryId,
 * aiGenerated}` and an outcome is `{platform, status, visibility, id, url, note}` with status one of uploaded
 * (private or draft, nothing public), published (public), skipped, dry_run or failed.
 */
export { buildPostText, PRIVATE_MEANS } from "../social-post.mjs";

/** The publishers short-video can use; `direct` is the default. */
export const PUBLISHERS = Object.freeze(["direct", "composio"]);
