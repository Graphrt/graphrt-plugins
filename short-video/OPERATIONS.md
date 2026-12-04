# short-video operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `short-video.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `get_niche` | Checks a niche (faults in `problem`); without one, lists all | niche |
| `generate_script` | Writes a video script for a niche with OpenAI (paid, ~US$0.002) | **niche**, topic |
| `render_video` | Makes the 1080x1920 MP4 from a script: voice, timed captions, motion graphics (paid, ~US$0.02/min; free with preview) | **niche**, **script**, music, preview, drawn, overlays |
| `plan_overlays` | Fills the video's own words (title, hook, scene headlines...) into the scenes the niche lists as overlays, and returns the scenes to render with three-render.render_scene plus the niche's ready clips; free, nothing is rendered | **niche**, **script** |
| `publish_video` | Posts a video to the niche's platforms, private by default; a dry run until SHORT_VIDEO_PUBLISH_DRY_RUN=0. Agents: opt-in, private only | **niche**, **video**, **video_title**, caption, hashtags, platforms, visibility |
| `check_publishing` | Checks the publisher's connections (or Composio key, accounts and tools) without posting |  |
| `wait_for_post_time` | Watch of the post_time trigger | cursor, timeout_seconds |

## Triggers

Events a host such as graphrt Desktop starts workflows on: it long-polls the watch node outside any run and starts one run per event, with the event's fields as inputs.

| Trigger | Title | Watch node | Description | Event fields |
|---------|-------|------------|-------------|--------------|
| `post_time` | When it is time to post | `short-video.wait_for_post_time` | A posting slot of one of your niches has come. | `niche`, `slot_at`, `slot_text`, `topic` |
