/**
 * What each platform needs from a publisher, independent of how it is reached (Composio now, the platforms' own
 * OAuth APIs in a later plugin): the visibility rules and the post text.
 *
 * A publisher is an object
 *   { name, publish({ platform, video, post, signal }) -> outcome, check({ platforms, signal }) -> report }
 * where `video` is `{path, fileName, sizeBytes}`, `post` is `{title, caption, hashtags, visibility, youtubeCategoryId}`
 * and an outcome is `{platform, status, visibility, id, url, note}` with status one of uploaded (private or
 * draft, nothing public), published (public), skipped, dry_run or failed.
 */

/** How "private" is done on each platform. */
export const PRIVATE_MEANS = Object.freeze({
  youtube: "uploaded as a private video (only you see it in YouTube Studio)",
  tiktok: "sent to your TikTok inbox as a draft (you finish and post it in the app)",
  instagram: "not uploaded: Instagram's API has no private or draft Reels, so only a public post is possible",
});

const MAX_YOUTUBE_TITLE = 100;
const MAX_YOUTUBE_DESCRIPTION = 5000;
const MAX_TIKTOK_CAPTION = 2200;
const MAX_INSTAGRAM_CAPTION = 2200;

/**
 * The text of a post on one platform.
 *
 * @param platform - youtube, tiktok or instagram (string)
 * @param post - `{title, caption, hashtags}` (object)
 * @returns `{title, text}`: title for YouTube, and the description or caption (object)
 */
export function buildPostText(platform, { title, caption, hashtags }) {
  const tags = platform === "youtube" && !hashtags.some((tag) => tag.toLowerCase() === "#shorts") ? [...hashtags, "#Shorts"] : hashtags;
  const body = [caption, tags.join(" ")].filter(Boolean).join("\n\n");
  if (platform === "youtube") return { title: truncate(title, MAX_YOUTUBE_TITLE), text: truncate(body, MAX_YOUTUBE_DESCRIPTION) };
  return { title, text: truncate(body, platform === "tiktok" ? MAX_TIKTOK_CAPTION : MAX_INSTAGRAM_CAPTION) };
}

function truncate(text, maxLength) {
  const characters = [...String(text ?? "")];
  return characters.length <= maxLength ? characters.join("") : `${characters.slice(0, maxLength - 1).join("")}…`;
}
