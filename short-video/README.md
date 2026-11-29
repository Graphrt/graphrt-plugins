# short-video

**Status:** experimental · **ToS risk:** low. Script, voice and render verified live; Composio publishing tested only with fakes. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that turns **one niche topic into a short vertical video**
(9:16, 1080x1920, 15-60 s) and posts it to **YouTube Shorts, TikTok and Instagram Reels**.

```
niche (JSON) ──> generate_script ──> render_video ─────────────────────────────────────> publish_video
                 OpenAI model        voice (OpenAI gpt-4o-mini-tts │ ElevenLabs)            Composio upload tools,
                 hook, scenes,       word timestamps (OpenAI Whisper)                       private/draft by default,
                 caption, hashtags   motion graphics + captions (ASS, drawn by libass)      dry run until turned on
                                     ffmpeg: H.264 + AAC, 1080x1920, 30 fps, -14 LUFS
```

A **niche** is configuration, never code: topic, audience, tone, length, colours and motion style, voice and its
spoken style, language (Indonesian by default, English supported), platforms, visibility, hashtags and a posting
schedule, in one JSON file. Two ready-made agents (English and Indonesian) run the whole thing with an approval
before anything is made and another before anything is posted, and the `post_time` trigger starts them at the
niche's posting times.

APIs used: OpenAI Responses (`/v1/responses`), Speech (`/v1/audio/speech`) and Transcriptions
(`/v1/audio/transcriptions`, `whisper-1` with word timestamps); ElevenLabs text-to-speech
(`/v1/text-to-speech/{voice_id}`); Composio API v3.1 (`/api/v3.1/files/upload/request`,
`/api/v3.1/tools/execute/{tool}`, `/api/v3.1/connected_accounts`, `/api/v3.1/tools/{tool}`).

> **Publishing is not yet verified against a live Composio account.** The Composio calls follow the documentation
> and are unit-tested against fakes; the Composio tool arguments (`YOUTUBE_UPLOAD_VIDEO`, `TIKTOK_UPLOAD_VIDEO`,
> `INSTAGRAM_POST_IG_USER_MEDIA`, `INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH`) and the file reference
> `{name, mimetype, s3key}` are taken from Composio's docs. Run `check_publishing` once you have a key: it compares
> the live tool schemas with what the plugin sends. Until `SHORT_VIDEO_PUBLISH_DRY_RUN=0`, `publish_video` only
> reports what it would send.

## Features
| Operation | What it does | Cost |
|-----------|--------------|------|
| `get_niche` | One niche, checked, with its next posting time; a missing or broken niche comes back as `problem` (for an if-else step). Without `niche`: every niche (yours in `SHORT_VIDEO_NICHES_DIR` and the presets) | free |
| `generate_script` | Hook, 3-6 scenes (narration, on-screen headline, keyword), call to action, caption, hashtags; avoids the niche's last 20 titles | ~US$0.002 |
| `render_video` | Voice, Whisper word timing, motion graphics and word-by-word captions, optional music; MP4 + cover JPEG + details JSON | ~US$0.02 per minute of voice |
| `publish_video` | Upload to the niche's platforms through Composio; one outcome per platform | free (Composio plan) |
| `check_publishing` | Key, connected accounts, Instagram id and live tool schemas, without posting | free |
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
- An OpenAI API key. For publishing: a Composio account with YouTube, TikTok and/or Instagram connected.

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
| `SHORT_VIDEO_INPUT_DIRS` | no | Comma-separated folders background music may be read from |
| `SHORT_VIDEO_PUBLISH_DRY_RUN` | no (default on) | Anything but `0` keeps `publish_video` a dry run |
| `SHORT_VIDEO_TOOL_ALLOW_PUBLISH` | no | `1` lets agents (tools) call `publish_video`, private only |
| `COMPOSIO_API_KEY` or `COMPOSIO_API_KEY_PATH` | for publishing | The Composio key, or a file that holds it |
| `COMPOSIO_USER_ID` | no (`default`) | The Composio user your accounts are connected under |
| `COMPOSIO_ACCOUNT_IDS` | no | Which connected account to use per platform when there are several, e.g. `youtube=ca_1,tiktok=ca_2` |
| `SHORT_VIDEO_INSTAGRAM_USER_ID` | for Instagram | Your Instagram professional account id (`ig_user_id`) |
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
| `publish.visibility` | `private` | `private` or `public` |
| `schedule` | none | Weekly slots `"mon 19:00"` or `"daily 12:00"` (24 h) in an IANA time zone; `"enabled": false` pauses it |

Unknown fields are errors, so a typo never goes unnoticed. Presets: `fakta-unik` (Indonesian science facts),
`tips-uang` (Indonesian money tips, `clean` style) and `space-facts` (English). Presets never fire the trigger.

## Ready-made agents
[`graphrt-agents.json`](graphrt-agents.json) ships **Make a short video** (`en`) and **Buat video pendek** (`id`).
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
- **Composio:** platform.composio.dev → Settings → API keys. Then, in Composio, connect your YouTube, TikTok and
  Instagram (professional) accounts for the user id you set in `COMPOSIO_USER_ID` (default `default`). Run
  `check_publishing`.
- **Instagram account id:** in Composio, run the Instagram "get user info" tool, or find it in Meta Business Suite.
- **ElevenLabs** (optional): elevenlabs.io → Profile → API keys; the voice id is in the Voice Library.

## Scopes
- YouTube (through Composio's YouTube connection): upload (`youtube.upload`).
- TikTok: Content Posting API (`video.upload`; public posts also need `video.publish` and an app TikTok has
  audited; until then TikTok allows only private/draft posts).
- Instagram: an Instagram professional account with `instagram_content_publish` (Instagram Graph API).

## Pricing
- OpenAI, per 35 s video with the defaults: script ~US$0.002 (gpt-5-mini), voice ~US$0.01 (gpt-4o-mini-tts),
  caption timing ~US$0.004 (whisper-1 at US$0.006 per minute). Together about **US$0.02-0.03**; check
  platform.openai.com/usage.
- ElevenLabs: by characters on your plan (~600 characters per video).
- Composio: per its plan (tool executions). The platforms themselves charge nothing to post.
- Rendering is local and free.

## Agent policy
| Operation | Agents (tools) | Why |
|-----------|----------------|-----|
| `get_niche`, `check_publishing` | free | Read only |
| `generate_script`, `render_video` | allowed | Paid but small (cents); never retried after an unknown outcome, errors say where to check billing. Writes only new files in `SHORT_VIDEO_OUTPUT_DIR` |
| `publish_video` | needs `SHORT_VIDEO_TOOL_ALLOW_PUBLISH=1`, **private only** | Posts to your accounts. Public posts only from a workflow step the owner set up |
| `wait_for_post_time` | node only | Trigger watch |

- `publish_video` is a dry run until `SHORT_VIDEO_PUBLISH_DRY_RUN=0`, whoever calls it.
- Private means: YouTube private video; TikTok draft in the app inbox (`publish: false`); Instagram is **skipped**
  (its API has no private or draft Reels).
- The video uploaded must be an `.mp4` inside the allowed folders; music only from `SHORT_VIDEO_INPUT_DIRS` (realpath
  check, no links out, no devices). The Composio key goes only to `backend.composio.dev`; the video bytes go only to
  an https presigned URL on a known storage host (S3, Azure Blob, R2, GCS, composio.dev), without the key.
- AI-generated content: TikTok uploads set `is_aigc: true`. Check each platform's rules on AI content and
  disclosure; the scripts are told to state only well-established facts, but read them before you post.

## Errors
| Kind | When |
|------|------|
| `auth_error` | A key is missing or refused (OpenAI, ElevenLabs, Composio) |
| `setup_required` | Output folder, ffmpeg (with libass/libx264), a key file or the Instagram id missing |
| `invalid_input` | A broken niche, a script that is too long or malformed, a voice too long even at 1.25x |
| `not_found` | Unknown niche, or a file outside the allowed folders |
| `permission_denied` | An agent tried to publish without the opt-in, or publicly |
| `rate_limited`, `api_error`, `network_error` | From OpenAI, ElevenLabs or Composio; paid calls are not retried and say where to check |
| `timeout`, `cancelled` | ffmpeg ran too long or the run was cancelled; nothing is kept |

`publish_video` reports a failure per platform (`status: failed` with the reason) and carries on with the others.

## License
Apache-2.0. The bundled Inter font is under the SIL Open Font License 1.1 ([fonts/Inter-LICENSE.txt](fonts/Inter-LICENSE.txt)).
