# social-publisher operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `social-publisher.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `publish_video` | Posts an MP4 to YouTube, TikTok and/or Instagram via their APIs, private by default; a dry run until SOCIAL_PUBLISHER_DRY_RUN=0. Agents: opt-in, private only | **video**, **video_title**, caption, hashtags, platforms, visibility, youtube_category_id, ai_generated, tiktok_interactions |
| `check_publishing` | Verifies each platform connection (token, refresh, account, limits) without posting | platforms |
