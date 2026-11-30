/**
 * What a post looks like on each platform, independent of how it is published (the platforms' own APIs, or a
 * provider such as Composio): the platform list, how "private" is done, and the post text within each platform's
 * limits. Shared by the social-publisher and short-video plugins.
 *
 * A post is `{title, caption, hashtags, visibility, youtubeCategoryId, aiGenerated, tiktokInteractions}`:
 *   visibility          "private" (default everywhere) or "public"
 *   aiGenerated         the video was made with AI (TikTok `is_aigc`, YouTube `containsSyntheticMedia`)
 *   tiktokInteractions  which of "comment", "duet", "stitch" viewers may use on TikTok (none unless listed)
 */

export const SOCIAL_PLATFORMS = Object.freeze(["youtube", "tiktok", "instagram"]);
export const SOCIAL_VISIBILITIES = Object.freeze(["private", "public"]);
export const TIKTOK_INTERACTIONS = Object.freeze(["comment", "duet", "stitch"]);

/** How "private" is done on each platform. */
export const PRIVATE_MEANS = Object.freeze({
  youtube: "uploaded as a private video (only you see it in YouTube Studio)",
  tiktok: "sent to your TikTok inbox as a draft (you finish and post it in the app)",
  instagram: "not uploaded: Instagram's API has no private or draft Reels, so only a public post is possible",
});

/** Where to look for a post on each platform, for messages after an unclear outcome. */
export const WHERE_TO_LOOK = Object.freeze({
  youtube: "YouTube Studio > Content",
  tiktok: "the TikTok app: inbox and profile",
  instagram: "the Instagram app: your profile's Reels",
});

export const PLATFORM_NAMES = Object.freeze({ youtube: "YouTube", tiktok: "TikTok", instagram: "Instagram" });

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
