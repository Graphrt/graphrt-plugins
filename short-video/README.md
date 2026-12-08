# short-video

**Status:** experimental · **ToS risk:** low. Script, voice and render verified live; publishing (direct platform APIs or Composio) tested only with fakes. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that turns **one niche topic into a short vertical video**
(9:16, 1080x1920, 15-60 s) and posts it to **YouTube Shorts, TikTok and Instagram Reels**.

```
niche (JSON) ──> generate_script ──> render_video ─────────────────────────────────────> publish_video
                 OpenAI model        voice (OpenAI gpt-4o-mini-tts │ ElevenLabs)            the platforms' own APIs
                 hook, scenes,       word timestamps (OpenAI Whisper)                       (or Composio), private/
                 caption, hashtags   motion graphics + captions (ASS, drawn by libass)      draft, dry run until on
                                     ffmpeg: H.264 + AAC, 1080x1920, 30 fps, -14 LUFS
```

A **niche** is configuration, never code: topic, audience, tone, length, colours and motion style, voice and its
spoken style, language (Indonesian by default, English supported), platforms, visibility, hashtags and a posting
schedule, in one JSON file. Two ready-made agents (English and Indonesian) run the whole thing with an approval
before anything is made and another before anything is posted, and the `post_time` trigger starts them at the
niche's posting times.

APIs used: OpenAI Responses (`/v1/responses`), Speech (`/v1/audio/speech`) and Transcriptions
(`/v1/audio/transcriptions`, `whisper-1` with word timestamps); ElevenLabs text-to-speech
(`/v1/text-to-speech/{voice_id}`). Publishing, by default (`SHORT_VIDEO_PUBLISHER=direct`), uses the platforms' own
APIs: YouTube Data API v3 resumable `videos.insert`, TikTok Content Posting API (inbox draft or Direct Post) and the
Instagram Graph API (Reels with a resumable upload to `rupload.facebook.com`). That code is shared with the
[social-publisher](../social-publisher/) plugin, whose connect command saves the tokens both plugins use.
With `SHORT_VIDEO_PUBLISHER=composio` it goes through Composio API v3.1 instead (`/api/v3.1/files/upload/request`,
`/api/v3.1/tools/execute/{tool}`, `/api/v3.1/connected_accounts`, `/api/v3.1/tools/{tool}`).

> **Publishing is not yet verified against live accounts.** The direct calls follow the platforms' docs (checked
> 2026-11) and the Composio calls Composio's; both are unit-tested against fakes. Run `check_publishing` first.
> Until `SHORT_VIDEO_PUBLISH_DRY_RUN=0`, `publish_video` only reports what it would send.

## Features
| Operation | What it does | Cost |
|-----------|--------------|------|
| `get_niche` | One niche, checked, with its next posting time; a missing or broken niche comes back as `problem` (for an if-else step). Without `niche`: every niche (yours in `SHORT_VIDEO_NICHES_DIR` and the presets) | free |
| `generate_script` | Hook, 3-6 scenes (narration, on-screen headline, keyword), call to action, caption, hashtags; avoids the niche's last 20 titles | ~US$0.002 |
| `plan_overlays` | Fills a video's own words into the 3D scenes its niche lists as overlays, to render with three-render | free |
| `render_video` | Voice, Whisper word timing, motion graphics and word-by-word captions, optional music, overlay clips; MP4 + cover JPEG + details JSON. `preview: true`: silent, no OpenAI | ~US$0.02 per minute of voice, free with `preview` |
| `publish_video` | Upload to the niche's platforms through their own APIs (or Composio); one outcome per platform | free (Composio: its plan) |
| `check_publishing` | Direct: each platform's connection (token, account, limits). Composio: key, connected accounts, Instagram id and live tool schemas. Never posts | free |
| `wait_for_post_time` | Node only: the watch of the `post_time` trigger | free |

The look: an animated gradient in the niche's palette with a vignette, drifting particles, a progress bar, an
opening title, one card per scene (counter, keyword chip, big headline, moving shapes), an end card with your handle,
and captions that light up each word as it is spoken. Style `pop` springs things in; `clean` slides and fades.
Everything stays inside the platforms' safe area (nothing important above 250 px or below 1500 px).

A voice that runs a little over 60 s is sped up (at most 1.25x, pitch kept); a longer one is refused with how much
to cut. A short voice is padded with the end card to at least 15 s.

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Why ffmpeg + libass for the motion graphics
The visuals are generated as an ASS subtitle document (vector shapes, transforms, moves, fades, karaoke-style word
highlights) and drawn by ffmpeg's libass over ffmpeg's `gradients` source, in **one ffmpeg run**. That needs no
browser, no npm dependency, no per-frame screenshots and no extra licence (Remotion needs a paid company licence
above a few employees), renders a 35 s video in about 20 s on a laptop, and works the same on Windows, macOS and Linux. The
font (Inter SemiBold, SIL Open Font License) ships with the plugin, so the text looks the same everywhere.

## Prerequisites
- Node.js 22 or newer.
- `ffmpeg` built with **libass**, **libx264** and the `gradients` source (any ffmpeg 5+ from `brew install ffmpeg`,
  `apt install ffmpeg`, `winget install Gyan.FFmpeg` or the static builds), on `PATH` or in
  `SHORT_VIDEO_FFMPEG_BINARY`. Without it `render_video` returns `setup_required`.
- An OpenAI API key. For publishing: your own YouTube, TikTok and Meta developer apps, connected once with
  social-publisher's connect command (see [its owner setup guide](../social-publisher/docs/owner-setup.md)), or a
  Composio account with the platforms connected.

## Installation
```bash
graphrt plugin install ./short-video
```
There is nothing to `npm install` (the `yaml` dev dependency is only for the tests).

## Environment variables
| Variable | Required | Meaning |
|----------|----------|---------|
| `SHORT_VIDEO_OUTPUT_DIR` | for `render_video` | Existing folder for videos, covers and details files. New files only, generated names, never overwritten |
| `OPENAI_API_KEY` or `OPENAI_API_KEY_PATH` | for scripts and videos | The key, or the path of a file that holds only the key |
| `SHORT_VIDEO_NICHES_DIR` | no | Folder of your niche files (`<id>.json`); they win over presets with the same id. Only these niches have posting schedules |
| `SHORT_VIDEO_INPUT_DIRS` | no | Comma-separated folders background music and overlay clips may be read from (overlay clips may also sit in the output folder) |
| `SHORT_VIDEO_PUBLISH_DRY_RUN` | no (default on) | Anything but `0` keeps `publish_video` a dry run |
| `SHORT_VIDEO_TOOL_ALLOW_PUBLISH` | no | `1` lets agents (tools) call `publish_video`, private only |
| `SHORT_VIDEO_PUBLISHER` | no (`direct`) | `direct`: the platforms' own APIs; `composio`: through Composio |
| `SOCIAL_PUBLISHER_TOKEN_DIR` | no | Direct: the token folder the connect command wrote (default `~/.graphrt/social-publisher`) |
| `SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE` | direct, YouTube | The Google OAuth client JSON (Desktop app), read when the YouTube token is refreshed |
| `SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY`, `SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET` or `..._SECRET_PATH` | direct, TikTok | The TikTok app's key and secret, for token refreshes |
| `SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE` | no (`draft`) | Direct: private TikTok posts as inbox drafts (`draft`) or "only me" Direct Posts (`self_only`) |
| `SOCIAL_PUBLISHER_META_GRAPH_VERSION` | no (`v27.0`) | Direct: Graph API version for Instagram |
| `COMPOSIO_API_KEY` or `COMPOSIO_API_KEY_PATH` | Composio | The Composio key, or a file that holds it |
| `COMPOSIO_USER_ID` | no (`default`) | The Composio user your accounts are connected under |
| `COMPOSIO_ACCOUNT_IDS` | no | Which connected account to use per platform when there are several, e.g. `youtube=ca_1,tiktok=ca_2` |
| `SHORT_VIDEO_INSTAGRAM_USER_ID` | Composio, Instagram | Your Instagram professional account id (`ig_user_id`); the direct publisher takes it from the connection |
| `ELEVENLABS_API_KEY` | for ElevenLabs niches | The ElevenLabs key |
| `SHORT_VIDEO_FFMPEG_BINARY` | no | Absolute path to ffmpeg |

Fixed on purpose (no setting): scripts use `gpt-5-mini`, the voice `gpt-4o-mini-tts`, captions `whisper-1`; one
ffmpeg run may take 10 minutes; files are capped at 512 MiB. The manifest lists few variables because the catalog
the desktop app downloads repeats every one.

Keys are read only from the environment or the named file, only when a call needs them, and never appear in
results, errors or logs. Keep key files outside any repository.

## Niches
A niche file (`fakta-unik.json` in `SHORT_VIDEO_NICHES_DIR`; copy one of [the presets](niches/) to start):

```json
{
  "id": "fakta-unik",
  "name": "Fakta Unik",
  "language": "id",
  "topic": "Fakta sains dan alam yang unik dan jarang diketahui",
  "audience": "Penonton Indonesia umur 16-35",
  "tone": "santai, penasaran, sedikit lucu",
  "topic_ideas": ["kenapa langit berwarna biru"],
  "duration_seconds": 35,
  "visual": { "style": "pop", "palette": ["#0B1026", "#3B1C71", "#C026D3"], "accent": "#FACC15", "background": "linear", "handle": "@faktaunik" },
  "voice": { "provider": "openai", "voice": "coral", "style": "Bicara santai dan bersemangat", "speed": 1.05 },
  "captions": { "words_per_line": 3, "uppercase": true },
  "publish": { "platforms": ["youtube", "tiktok", "instagram"], "visibility": "private", "hashtags": ["#faktaunik"], "youtube_category_id": "27" },
  "schedule": { "timezone": "Asia/Jakarta", "slots": ["mon 19:00", "wed 19:00", "daily 12:00"] }
}
```

| Field | Default | Meaning |
|-------|---------|---------|
| `id`, `name`, `topic` | required | The id must match the file name |
| `language` | `id` | `id` (Indonesian) or `en` |
| `duration_seconds` | 35 | Target length, 15-60 |
| `visual.style` | `pop` | `pop` or `clean` |
| `visual.palette` | dark indigo | 2-4 background colours; `accent` and `text_color` too |
| `visual.background` | `linear` | `linear`, `radial`, `circular` or `spiral` gradient |
| `voice.provider` | `openai` | `openai` (voices alloy, ash, ballad, coral, echo, fable, nova, onyx, sage, shimmer, verse) or `elevenlabs` (needs `elevenlabs_voice_id`, optional `elevenlabs_model`, default `eleven_multilingual_v2`) |
| `voice.style` | lively creator voice | How the OpenAI voice speaks (gpt-4o-mini-tts instructions) |
| `voice.speed` | 1 | 0.8-1.3 |
| `overlays` | none | Clips with alpha laid over the background, under the captions, or 3D scenes drawn per video: see [3D and other overlay clips](#3d-and-other-overlay-clips) and [3D layers that follow the video's content](#3d-layers-that-follow-the-videos-content) |
| `publish.visibility` | `private` | `private` or `public` |
| `schedule` | none | Weekly slots `"mon 19:00"` or `"daily 12:00"` (24 h) in an IANA time zone; `"enabled": false` pauses it |

Unknown fields are errors, so a typo never goes unnoticed. Presets: `fakta-unik` (Indonesian science facts),
`tips-uang` (Indonesian money tips, `clean` style) and `space-facts` (English). Presets never fire the trigger.

## 3D and other overlay clips
A video can carry **overlay clips**: finished videos with an alpha channel (`.webm` with VP9 alpha, or `.mov` such as ProRes 4444) laid
over the gradient and under the captions, from a moment of the script. They are made by another plugin, usually
[three-render](../three-render/) (3D text, a product spin, a logo reveal, rendered on the CPU, free), and handed over as a file, so
the two plugins stay independent: this plugin only reads the clip.

An overlay is `{clip, at, position, scale}`:

| Field | Default | Meaning |
|-------|---------|---------|
| `clip` | required | File name or path of a `.mov` or `.webm` in `SHORT_VIDEO_INPUT_DIRS` or in the output folder (where three-render writes by default if both use one folder) |
| `at` | `hook` | Seconds from the start (a number), or `hook`, `scene-1`, `scene-2`, ..., `cta`, `outro` (the last 1.2 s). A scene or `cta` the script does not have is an error |
| `position` | `full` | `full`: the clip covers the 1080x1920 frame (render it at that size). `top`, `center`, `bottom`: a smaller clip centred there |
| `scale` | 0.8 | Width as a fraction of the frame for `top`, `center` and `bottom` |

At most four. They go in the niche (`"overlays": [{"clip": "brand-sting.webm", "at": "hook", "position": "center", "scale": 0.7}]`, the same
clip on every video of that niche) or in the `overlays` argument of `render_video`, which replaces the niche's (an empty list means none) so a
workflow can render a clip per video first:

```yaml
- id: title
  type: three-render.render_scene
  scene: { template: text-3d, params: { text: "{{#start.title#}}" }, duration: 3, background: transparent }
  format: webm
- id: video
  type: short-video.render_video
  niche: fakta-unik
  script: "{{#script.data#}}"
  overlays: [{ clip: "{{#title.data.file_name#}}", at: scene-1 }]
```
A complete workflow is [three-render/examples/short-video-3d-title.yaml](../three-render/examples/short-video-3d-title.yaml). The overlay adds a
few seconds to the render (1 to 3 s on a 24-core machine for a 29 s video, see the three-render docs) and costs nothing;
the result reports each overlay's `start_seconds`.

## 3D layers that follow the video's content
A niche can list **scenes** instead of finished clips, and the 3D layer is then drawn for each video from that video's own words. An overlay with `scene`
instead of `clip` is a [three-render](../three-render/) scene (`template`, `params`, `colors`, `duration`, `fps`, `width`, `height`, `background`) plus the
usual `at`, `position`, `scale` and a `format` (`webm`, the default, or `mov`):

```json
"overlays": [
  { "scene": { "template": "text-3d", "params": { "text": "{scene.1.headline:24}" }, "colors": { "primary": "{niche.accent}" }, "duration": 3 }, "at": "scene-1" },
  { "scene": { "template": "logo-reveal", "params": { "text": "{niche.handle}" } }, "at": "cta", "position": "center", "scale": 0.7 }
]
```
In any text of `params` and `colors`, placeholders are replaced by the video's words: `{title}`, `{hook}`, `{call_to_action}`, `{caption}`,
`{scene.N.headline}`, `{scene.N.keyword}`, `{scene.N.narration}` (N from 1), `{niche.name}`, `{niche.handle}`, `{niche.accent}`, `{niche.text_color}`,
`{niche.palette.N}` (N from 1 to 4). `{title:30}` cuts to at most 30 characters at a word boundary. An unknown placeholder is an error when the niche is read, and one with no
text in this script (no call to action, no handle) is an error when planned, never a silent blank. The scene is drawn on a transparent background unless it says otherwise;
render it at 1080x1920 for `full`.

A plugin cannot call another plugin, so a workflow does the chaining, with three steps and no code of yours (no `code` node):

1. **`short-video.plan_overlays`** (free, reads only): `niche` and `script` in, `clips` out (the scenes with the words filled in, each with `output_name`, `format`, `at`, `position`, `scale`)
   and `static` (the niche's finished clips).
2. An **`iteration`** over `clips` whose body is **`three-render.render_scene`** (`scene`, `format`, `output_name` from the item); the iteration's output is the list of results.
3. **`short-video.render_video`** with `drawn` = that list. `drawn` holds one three-render result per scene overlay of the niche, in the order the niche lists them (the
   `file_name` of each, which for a `png_sequence` result becomes `<folder>/sequence.json`); the niche's finished clips stay where they are. A niche that lists scenes, with
   no `drawn` or a different number, makes `render_video` stop with an error that says what to do, instead of rendering without them.

The complete workflow is [three-render/examples/short-video-niche-3d.yaml](../three-render/examples/short-video-niche-3d.yaml) (with the niche and a script in
`three-render/examples/niche-3d/`). It runs end to end with `graphrt run`, and with `preview: true` it costs nothing; see
[three-render's docs](../three-render/docs/graphrt-cli-check.md) for the run.

### PNG sequences as overlays
A `png_sequence` render of three-render is a folder, and an overlay names it by the `sequence.json` inside: `"clip": "<folder>/sequence.json"` (a `drawn` result does this itself).
The plugin reads `sequence.json` (it must be the one three-render writes: pattern `frame-%06d.png`, 1 to 1800 frames, 1 to 60 fps) and checks every frame before ffmpeg
sees it: a plain PNG file, no link, one hard link, in that same folder. The frames play at the sequence's own frame rate from the overlay's moment. A niche scene can ask for it
with `"format": "png_sequence"`. Any other `.json` file is refused as a clip.

### Free previews
`render_video` with `preview: true` makes a silent video with the captions spread evenly over the time the script would take to read (0.4 s a word, at least 15 s), and calls
neither OpenAI nor ElevenLabs. Use it to check a niche's look, overlays and timing before paying for a voice. The result says `preview: true` and `voice.provider: "preview"`.

## Ready-made agents
[`graphrt-agents.json`](graphrt-agents.json) ships **Make a short video** (`en`) and **Buat video pendek** (`id`), and the same two with 3D layers, **Make a short video with 3D layers** and
**Buat video pendek dengan lapisan 3D**. The 3D ones also use the [three-render](../three-render/) plugin, which they declare with `uses_plugins: ["three-render"]` in the agents file (the repository's
rules for ready-made agents allow another plugin's steps and the `iteration` step only when an agent says so): after the script they run `plan_overlays`, draw each of the niche's 3D scenes
with `three-render.render_scene`, and give the results to `render_video`. A niche with no scenes just gets no layers. Drawing needs the three-render plugin installed (Linux only), costs nothing, and comes after the first question like
every other step that creates something.
They use no AI model step of graphrt: check the niche → ask (with the cost) → `generate_script` →
`render_video` → show the video path and the script → ask again → `publish_video` with `visibility: private` →
say what happened. Cancelling at the first question spends nothing; at the second the video is kept and nothing is
uploaded. Both validate with `graphrt validate short-video/agents/<file>.yaml --plugins .`.

To post on a schedule, put your niche (with `schedule`) in `SHORT_VIDEO_NICHES_DIR` and start the agent from the
**When it is time to post** trigger in graphrt Desktop: at each slot it starts a run with that niche and asks you
before making and before posting.

## Credentials
- **OpenAI:** platform.openai.com → API keys → Create new secret key. Save it in a file (e.g.
  `~/.config/graphrt-secrets/openai.key`, mode 600) and set `OPENAI_API_KEY_PATH`, or set `OPENAI_API_KEY`.
- **Direct publishing (default):** create the apps and connect each platform once as
  [social-publisher's owner setup guide](../social-publisher/docs/owner-setup.md) says
  (`node bin/connect.mjs youtube|tiktok|instagram` in the social-publisher folder). Set the same `SOCIAL_PUBLISHER_*`
  variables for short-video, then run `check_publishing`. Tokens stay in the token folder (mode 0600), never here.
- **Composio** (`SHORT_VIDEO_PUBLISHER=composio`): platform.composio.dev → Settings → API keys. Then, in Composio, connect your YouTube, TikTok and
  Instagram (professional) accounts for the user id you set in `COMPOSIO_USER_ID` (default `default`). Run
  `check_publishing`.
- **Instagram account id:** in Composio, run the Instagram "get user info" tool, or find it in Meta Business Suite.
- **ElevenLabs** (optional): elevenlabs.io → Profile → API keys; the voice id is in the Voice Library.

## Scopes
- YouTube: upload (`youtube.upload`; the direct connection also asks `youtube.readonly` to name the channel).
- TikTok: Content Posting API (`video.upload`; public posts also need `video.publish` and an app TikTok has
  audited; until then TikTok allows only private/draft posts).
- Instagram: an Instagram professional account with `instagram_content_publish` (Instagram Graph API).

## Pricing
- OpenAI, per 35 s video with the defaults: script ~US$0.002 (gpt-5-mini), voice ~US$0.01 (gpt-4o-mini-tts),
  caption timing ~US$0.004 (whisper-1 at US$0.006 per minute). Together about **US$0.02-0.03**; check
  platform.openai.com/usage.
- ElevenLabs: by characters on your plan (~600 characters per video).
- Composio (only with `SHORT_VIDEO_PUBLISHER=composio`): per its plan (tool executions). The platforms themselves
  charge nothing to post; their limits are listed in [social-publisher](../social-publisher/README.md#pricing).
- Rendering is local and free.

## Agent policy
| Operation | Agents (tools) | Why |
|-----------|----------------|-----|
| `get_niche`, `check_publishing` | free | Read only |
| `plan_overlays` | allowed | Free, read only |
| `generate_script`, `render_video` | allowed | Paid but small (cents); never retried after an unknown outcome, errors say where to check billing. Writes only new files in `SHORT_VIDEO_OUTPUT_DIR` |
| `publish_video` | needs `SHORT_VIDEO_TOOL_ALLOW_PUBLISH=1`, **private only** | Posts to your accounts. Public posts only from a workflow step the owner set up |
| `wait_for_post_time` | node only | Trigger watch |

- `publish_video` is a dry run until `SHORT_VIDEO_PUBLISH_DRY_RUN=0`, whoever calls it.
- Private means: YouTube private video; TikTok draft in the app inbox (or, direct with `self_only`, an "only me"
  post); Instagram is **skipped** (its API has no private or draft Reels).
- The video uploaded must be an `.mp4` inside the allowed folders; music only from `SHORT_VIDEO_INPUT_DIRS` (realpath
  check, no links out, no devices). Direct: tokens go only to the platforms' API hosts, and upload addresses are
  checked (`www.googleapis.com`, `*.tiktokapis.com`, `rupload.facebook.com`). Composio: the key goes only to
  `backend.composio.dev`, and the video bytes go only to an https presigned URL on a known storage host (S3, Azure
  Blob, R2, GCS, composio.dev), without the key.
- AI-generated content: TikTok uploads set `is_aigc: true` and YouTube uploads `containsSyntheticMedia: true`. Check each platform's rules on AI content and
  disclosure; the scripts are told to state only well-established facts, but read them before you post.

## Errors
| Kind | When |
|------|------|
| `auth_error` | A key is missing or refused (OpenAI, ElevenLabs, Composio), or a direct connection expired (that platform fails; connect it again) |
| `setup_required` | Output folder, ffmpeg (with libass/libx264), a key file, the Instagram id, or a direct connection missing |
| `invalid_input` | A broken niche, a script that is too long or malformed, a voice too long even at 1.25x |
| `not_found` | Unknown niche, or a file outside the allowed folders |
| `permission_denied` | An agent tried to publish without the opt-in, or publicly |
| `rate_limited`, `api_error`, `network_error` | From OpenAI, ElevenLabs or Composio; paid calls are not retried and say where to check |
| `timeout`, `cancelled` | ffmpeg ran too long or the run was cancelled; nothing is kept |

`publish_video` reports a failure per platform (`status: failed` with the reason) and carries on with the others.

## Changelog
All notable changes to this plugin. Versions match the `short-video-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [0.3.2-experimental.1] - Unreleased

#### Changed
- Held back from production: this plugin is `experimental` (unofficial access, scraping or unverified signing), so it is released as a pre-release (beta channel) only. Earlier 0.x versions are withdrawn from the marketplace's stable channel; copies already installed keep working.

### [0.3.1] - Unreleased

#### Changed
- Audit fixes (input limits and safer defaults); the plugin stays `experimental`.

## License
Apache-2.0. The bundled Inter font is under the SIL Open Font License 1.1 ([fonts/Inter-LICENSE.txt](fonts/Inter-LICENSE.txt)).
