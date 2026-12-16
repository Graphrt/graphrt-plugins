# Graphrt plugins

[![CI](https://github.com/Graphrt/graphrt-plugins/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Graphrt/graphrt-plugins/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-2DD4BF)](LICENSE)

Official plugins and agent skills for [Graphrt](https://graphrt.com): each plugin adds workflow nodes and agent
tools for one service or local capability, and installs on its own.

- [Install](#install)
- [Quick start](#quick-start)
- [What a plugin gives you](#what-a-plugin-gives-you)
- [Plugins](#plugins)
- [Skills](#skills)
- [Plugin status](#plugin-status)
- [Documentation](#documentation)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Install
You need the Graphrt CLI ([install instructions](https://github.com/Graphrt/graphrt#install)) and Node.js 20 or
newer, which runs the plugins. Graphrt Desktop installs plugins from the same catalog in its UI.

Install a plugin by name from the signed release catalog:

```bash
graphrt plugin search weather          # browse the catalog
graphrt plugin install open-meteo      # latest version, into ~/.graphrt/plugins
graphrt plugin install open-meteo@0.1.0
```

Each plugin's README lists the environment variables and credentials it needs. Plugins that request plaintext
secrets only receive them when you trust them (`--trust-plugin <name>`). The release and catalog format, and how to
install a tarball by hand, are in [docs/catalog.md](docs/catalog.md).

## Quick start
[open-meteo](open-meteo/) needs no API key. Install it and run its example workflow (a 3-day forecast for
Jakarta):

```bash
graphrt plugin install open-meteo
graphrt nodes | grep open-meteo        # open-meteo.get_forecast, open-meteo.search_locations, ...
graphrt run ~/.graphrt/plugins/open-meteo/example.yaml
```

To try plugins from a checkout of this repository without installing them, point `--plugins` at the repository:

```bash
git clone https://github.com/Graphrt/graphrt-plugins.git
cd graphrt-plugins
graphrt run open-meteo/example.yaml --plugins .
```

## What a plugin gives you
- **Workflow nodes and agent tools.** Every API operation is a workflow node (`<plugin>.<operation>`) and an
  agent tool (`<operation>`). Token refresh and high-risk writes (such as marketplace price, stock and shipping
  changes, or WhatsApp Desktop sends) are node only, so an LLM can never call them.
- **Read-only `api_request` for agents.** An agent calling `api_request` as a tool may only use GET; writes go
  through a workflow node or a dedicated operation.
- **Approval before sending or paying.** Tools that send messages or move money declare `effects`, and Graphrt
  0.7.0 and newer ask a person before an agent runs them ([details](docs/catalog.md#minimum-graphrt-version)).
- **Per-user tokens.** Plugins whose credential belongs to one end user (GitHub, Slack, Notion, Google Workspace,
  Microsoft 365 and others) accept `<PLUGIN>_TOOL_TOKEN_SOURCE=context`, so agent tools act with the end user's own
  token from the agent's `tool_context` ([details](docs/declarative-plugins.md#per-user-tool-tokens-toolusertoken)).
- **Signed, pinned releases.** Every version is a GitHub Release whose manifest pins the plugin's files by
  checksum, and the catalog indexes are signed with minisign ([docs/catalog.md](docs/catalog.md)).
- **WebAssembly builds.** [`wasm/`](wasm/) has sandboxed WebAssembly builds of open-meteo, currency-rates,
  wikipedia, web-search and supabase, for agents where starting Node.js is too slow
  ([Picking a runtime](wasm/README.md#picking-a-runtime)). The Node.js plugin stays the default.
- **MCP server presets.** A plugin with `runtime: mcp` ships no code: its manifest declares a remote MCP server
  that Graphrt Desktop adds and signs in to ([upwork](upwork/) is one;
  [manifest spec](https://github.com/Graphrt/graphrt/blob/main/docs/plugin-manifest.md#runtime-mcp)).

Each plugin's `README.md` covers setup (tokens, permissions, platform limits) and its `OPERATIONS.md` lists every
operation.

## Plugins
| Plugin | Status | ToS risk | What it does | Operations |
|--------|--------|----------|--------------|-----------:|
| [google-maps-scraper](google-maps-scraper/) | experimental | **high** | Searches Google Maps with a headless browser and extracts business phone numbers (free, no API key) | 1 |
| [meta-api](meta-api/) | beta | low | Facebook Page posts and comments, Instagram publishing and comments, Messenger and Instagram Direct | 25 |
| [threads-api](threads-api/) | beta | low | Threads profile, publishing, replies, moderation, mentions and search | 16 |
| [x-api](x-api/) | beta | medium | X posts, replies, likes, reposts, DMs and media upload (X bills per request) | 21 |
| [youtube-api](youtube-api/) | beta | low | YouTube channel, videos, comments, moderation and live chat | 15 |
| [linkedin-api](linkedin-api/) | beta | **high** | LinkedIn posts, images, comments and reactions for members and organizations | 15 |
| [tiktok-api](tiktok-api/) | experimental | medium | TikTok profile, videos and publishing, plus comments and DMs via the Business API | 19 |
| [state-store](state-store/) | stable | none | Local state for polling workflows: seen-id sets with TTL (`filter_unseen`), JSON key/values and atomic counters | 11 |
| [text-compare](text-compare/) | stable | none | Compare a written narrative with a reference text, entry by entry, with no model, and render a Markdown report of checks | 2 |
| [pii-mask](pii-mask/) | stable | none | Replace personal data (emails, phones, NIK, NPWP, cards, bank accounts, person names, addresses, your own fields) with tokens before a model sees it, restore it after, and fail a run that still leaks; all local | 3 |
| [collab-webhooks](collab-webhooks/) | stable | none | A collaboration server service: posts workspace events (a project changed, a version saved, someone joined) to a webhook such as Slack or Teams, signed with HMAC-SHA256 | 1 |
| [computer-control](computer-control/) | experimental | medium | Control macOS apps (incl. WhatsApp Desktop) via the Accessibility tree: read UI, click, type, keys, clipboard, screenshots — limited to an app allowlist | 17 |
| [whatsapp-web](whatsapp-web/) | experimental | **high** | Your personal WhatsApp in the background via a headless WhatsApp Web session: read chats, send messages and files (rate limited) | 7 |
| [whatsapp-api](whatsapp-api/) | beta | low | WhatsApp Business Cloud API: send text, templates, media and interactive messages, manage templates and the profile | 19 |
| [google-sheets](google-sheets/) | beta | none | Google Sheets: read ranges, append rows, update and clear cells, find and upsert rows by header (OAuth or service account) | 11 |
| [google-business-profile-api](google-business-profile-api/) | beta | low | Google Business Profile: locations, hours, reviews and replies, posts and daily performance metrics (API access needs Google approval) | 13 |
| [shopee-api](shopee-api/) | experimental | low | Shopee Open Platform v2 (signed): shop info, products, stock and price, orders and shipping, seller chat | 15 |
| [tiktok-shop-api](tiktok-shop-api/) | experimental | low | TikTok Shop Partner API (signed): shops, products, inventory and price, orders, fulfillment, returns, customer service | 15 |
| [email](email/) | stable | low | Send email over SMTP and read, flag and move messages over IMAP (Gmail, Outlook or any provider), with a daily send cap | 8 |
| [notion-api](notion-api/) | beta | none | Notion: search, create pages with simple property values, update properties, query databases (data sources), append paragraphs, comments | 15 |
| [airtable-api](airtable-api/) | beta | none | Airtable: list bases and schemas, list/find/get records (safely escaped formulas), create, update and upsert records (deletes are node only) | 10 |
| [google-calendar](google-calendar/) | beta | none | Google Calendar: events with Meet links, free/busy and DST-aware free-slot search, idempotent booking; agent tools limited to allowed calendars (OAuth or service account) | 10 |
| [web-browser](web-browser/) | stable | low | Read public web pages in a headless browser: readable text or markdown, links, CSS-selector extraction and screenshots; public hosts only (no loopback, private or metadata addresses), robots.txt respected, no clicking or typing | 4 |
| [browser-automation](browser-automation/) | experimental | medium | Act on websites the owner allowlists in a real Chromium: open, structured page snapshot with stable refs, click, type, press, select, wait, extract and screenshot; saved logins made by hand in a visible browser and stored encrypted, bound to their domains; a click recorder that turns what you do in a visible window into a workflow (login forms and sensitive fields are never read); public hosts only, robots.txt respected for anonymous sessions, rate and action caps, no JavaScript, uploads, downloads or bot-detection evasion; agent clicks, typing and saved logins need an opt-in | 16 |
| [mobile-automation](mobile-automation/) | experimental | low | QA of analytics tracking in Android and iOS apps through Appium, adb and xcrun: open an allowlisted app on an emulator or simulator (optional build install, Firebase debug logging, test account from secrets), tap, type, scroll, swipe, deep links and screenshots, and `capture_events` reads the Firebase/GA4 events the app logged (name and parameters, with a cursor) from logcat or the simulator log; one device runs one job at a time (device lock, queue or a clear error); programs are an allowlist (adb, appium, xcrun) with argument arrays, no shell; iOS is experimental and needs macOS; agent taps, typing and deep links need an opt-in | 10 |
| [postgres](postgres/) | stable | none | PostgreSQL: parameterised queries in database-enforced read-only transactions with timeouts and row/byte caps, writes and DDL (nodes, or agents with an opt-in), tables, columns and plans | 5 |
| [mysql](mysql/) | stable | none | MySQL and MariaDB: parameterised queries with a server-enforced read-only session and transaction (DDL refused too), timeouts and row/byte caps, writes and DDL (nodes, or agents with an opt-in), tables, columns and plans | 5 |
| [sqlite](sqlite/) | stable | none | SQLite files in allowed directories (built-in node:sqlite, Node.js 22.13+): parameterised queries on read-only connections, a killable worker per call for timeouts, writes and DDL (nodes, or agents with an opt-in), tables, columns and plans | 5 |
| [duckdb](duckdb/) | stable | none | SQL (DuckDB) over local CSV, TSV, Parquet and JSON files and rows from earlier nodes: named queries, $name parameters, hashed personal data columns, read only in a sandboxed database | 1 |
| [sql-lint](sql-lint/) | stable | none | Check SQL before it runs and compare queries by structure with sqlglot (Python, any dialect, no database): parse errors, documented and fully qualified tables, read-only statements, SELECT * and personal columns in row-level outputs; tables, filters, join keys and aggregates of two queries scored | 2 |
| [mongodb](mongodb/) | stable | none | MongoDB: find, count, distinct and aggregate with Extended JSON, list databases and collections, insert/update/replace/delete; agent tools read-only unless opted in, never server-side JavaScript | 14 |
| [redis](redis/) | stable | none | Redis: binary-safe strings, hashes, lists, sets, sorted sets, streams, SCAN and publish with an optional key prefix; agent tools read-only unless opted in, a node-only `command` escape hatch with a denylist | 31 |
| [slack](slack/) | beta | low | Slack Web API: conversations, history and threads, post/edit messages, reactions, users, file uploads and message search; agent posts need an opt-in, deletes are node only | 18 |
| [discord](discord/) | beta | low | Discord bot (REST API v10): servers, channels, messages, reactions, members and threads; agent sends need an opt-in, deletes are node only, no pings by default | 21 |
| [microsoft-teams](microsoft-teams/) | beta | low | Microsoft Teams via Microsoft Graph (delegated OAuth, any tenant): teams, channels, channel messages and replies, chats and members; agent sends need an opt-in | 17 |
| [microsoft-graph](microsoft-graph/) | beta | low | Microsoft Graph (delegated OAuth, any tenant): Outlook mail list/read/send/drafts/replies, calendar events and users; agent sends need an opt-in and an optional recipient allowlist, deletes are node only | 22 |
| [gmail-api](gmail-api/) | beta | low | Gmail API: search and read messages and threads, labels, drafts, attachments, and send with safely built MIME (OAuth or service account); agent sends need an opt-in and an optional recipient allowlist | 18 |
| [google-docs](google-docs/) | beta | none | Google Docs: read documents (with tabs), create, insert text, replace text for templates, raw batch updates behind an opt-in (OAuth or service account) | 6 |
| [google-drive](google-drive/) | beta | none | Google Drive: search (escaped queries) and list files, export and download to a directory, upload, folders, copy, rename/move, shared drives; sharing, trash and delete are node only (OAuth or service account) | 17 |
| [elevenlabs](elevenlabs/) | beta | none | ElevenLabs: text to speech and sound effects saved as audio files, Scribe speech to text, voices, models, history and usage (paid per character/minute; cloning and deletes node only) | 12 |
| [openai-audio](openai-audio/) | beta | none | OpenAI audio: text to speech saved as audio files, transcription (gpt-4o-transcribe, diarize, whisper-1) and translation to English from URLs or an allowlisted folder (paid per minute/character) | 5 |
| [deepgram](deepgram/) | beta | none | Deepgram: Nova-3 pre-recorded transcription by URL or file (diarization, summaries, redaction), Aura-2 text to speech saved as audio files, text intelligence, models, balances and request history (paid per minute/character) | 10 |
| [assemblyai](assemblyai/) | beta | none | AssemblyAI: upload audio, transcribe and wait (speakers, PII redaction, audio intelligence; US or EU), sentences, paragraphs, subtitles, word search and LLM Gateway prompts (paid per hour; deletes node only) | 12 |
| [stable-audio](stable-audio/) | beta | none | Stability AI Stable Audio: music and sound effects from text (2.5, and 3.0 as a job up to 380 s), audio-to-audio and inpainting saved as audio files, credit balance (paid in credits) | 8 |
| [runway](runway/) | beta | none | Runway API: image, text and video to video, video upscale and text to image as polled tasks with downloads, task status and credits (paid per credit; cancel/delete node only) | 10 |
| [luma-ai](luma-ai/) | beta | none | Luma AI (current Agents API): Ray 3.2 text/image to video, video edit and reframe, uni-1 images as polled jobs with downloads, credits and usage (paid; deletes node only) | 10 |
| [google-veo](google-veo/) | stable | none | Google Veo 3.1 GA models on Vertex AI (the Gemini API's Veo previews were shut down): text, image and extend to video as long-running operations, inline video saving, operation status (paid per second; OAuth) | 3 |
| [replicate-video](replicate-video/) | beta | none | Replicate predictions for video models (Veo, Kling, Hailuo, Wan, ...): run and wait with long time limits and downloads, prediction status, model discovery (paid per model; cancel and webhooks node only) | 13 |
| [kling](kling/) | beta | none | Kling AI (official API): text, image and omni video with Kling 4.0/3.0/2.x as polled tasks with downloads, task queries and resource packages (paid per second; callbacks node only) | 10 |
| [minimax-video](minimax-video/) | beta | none | MiniMax video: H3 text/image/reference to video (V2) and Hailuo 2.3 (V1) as polled tasks with downloads, task status and file retrieval (paid; delete and callbacks node only) | 10 |
| [openai-images](openai-images/) | beta | none | OpenAI Images: generate and edit images with GPT Image and DALL·E (masks, reference images), saved to a local folder (paid per call) | 5 |
| [stability-ai](stability-ai/) | beta | none | Stability AI Stable Image: generate (Ultra, Core, SD 3.5), upscale (incl. async creative), edit and control images, saved to a local folder (paid in credits) | 19 |
| [replicate](replicate/) | beta | none | Replicate: run official models, versions and deployments as predictions (waits for the job, downloads outputs), search and browse models (paid per run) | 16 |
| [fal-ai](fal-ai/) | beta | none | fal.ai: run any fal model through the queue (waits, saves media), check, fetch or cancel requests, search models and prices (paid per run) | 7 |
| [ideogram](ideogram/) | beta | none | Ideogram: generate (4.5 and 3.0), remix, precise edit, inpaint, reframe, upscale, remove background and describe images, with free dry-run price quotes (paid per image) | 12 |
| [google-imagen](google-imagen/) | beta | none | Google image generation via the Gemini Interactions API (Nano Banana models; Imagen itself is shut down): generate, multi-turn and multi-image edits, saved to a local folder (paid per image) | 8 |
| [openai](openai/) | stable | none | OpenAI API for a second model: Responses and chat completions (non-streaming), embeddings, moderation, models, files and the Batch API (paid calls never retried; batches and mcp tools opt-in for agents; deletes and cancels node only) | 18 |
| [anthropic](anthropic/) | beta | none | Claude API (version 2026-10-21) for a second model: messages (non-streaming), token counting, models, files and Message Batches with parsed JSONL results (deletes and cancels are node only) | 15 |
| [gemini](gemini/) | stable | none | Google Gemini API for a second model: generateContent (non-streaming), countTokens, embeddings, models and the Files API with resumable upload (`delete_file` is node only) | 11 |
| [groq](groq/) | beta | none | Groq API (fast open models): chat completions (non-streaming), Whisper transcription and translation, text to speech, models, files and batches (deletes and cancels are node only) | 16 |
| [mistral](mistral/) | beta | none | Mistral AI API: chat and FIM completions (non-streaming), embeddings, moderation, OCR of PDFs and images to markdown, models, files and batch jobs (deletes and cancels are node only) | 18 |
| [ollama](ollama/) | stable | none | Local Ollama server (`OLLAMA_URL` defaults to localhost, optional `OLLAMA_API_KEY` for proxies): generate, chat and embed (non-streaming), list and show models; pull, copy and delete are node only | 11 |
| [embeddings](embeddings/) | stable | none | Provider-agnostic text embeddings over the OpenAI-compatible `/embeddings` API (OpenAI, Mistral, Gemini, Voyage, Ollama or a custom host, chosen by env) plus `rank_by_similarity` for semantic search with scores | 2 |
| [deepl](deepl/) | beta | none | DeepL API (Free and Pro): translate and rephrase text, translate documents, usage, languages and glossaries (read) | 11 |
| [google-tag-manager](google-tag-manager/) | beta | none | Google Tag Manager API v2, read only: accounts, containers, workspaces, tags, triggers, versions and the live (published) version (OAuth or service account; scope tagmanager.readonly) | 13 |
| [google-translate](google-translate/) | beta | none | Google Cloud Translation Basic (v2) with an API key in a header: translate text, detect language, list languages | 4 |
| [google-vision](google-vision/) | beta | none | Google Cloud Vision with an API key: OCR, labels, faces, safe search and any feature mix for an image URL (downloaded by the plugin), `gs://` URI or allowed local file, plus batch pass-throughs for images and one PDF; billed calls never retried | 7 |
| [github](github/) | stable | none | GitHub REST API (2026-03-10): repos, issues, pull requests, contents, code/issue search, releases, Actions runs, notifications; agent writes opt-in, merges/commits/releases node only | 33 |
| [gitlab](gitlab/) | beta | none | GitLab REST API v4 on gitlab.com or self-hosted (`GITLAB_BASE_URL`): projects, issues, merge requests, pipelines, repository files; agent writes opt-in, merges/commits node only, CI variables never reachable by tools | 28 |
| [jira](jira/) | beta | none | Jira Cloud REST API v3: JQL search (enhanced `search/jql`), issues, assign, transitions, comments (plain text converted to ADF), projects and issue types; site validated to `*.atlassian.net`, agent writes opt-in | 16 |
| [linear](linear/) | beta | none | Linear GraphQL API with fixed query documents: issues (list with filters, search, create, update), comments, projects, teams, workflow states, users; agent writes opt-in, delete node only | 16 |
| [sentry](sentry/) | beta | none | Sentry (sentry.io, us/de region): organizations, projects, releases, issues and events with stack traces; resolve, ignore (archive) and assign are agent opt-in, delete node only | 14 |
| [vercel](vercel/) | beta | none | Vercel REST API: deployments (list, inspect, build logs, cancel), projects, domains and DNS config check; environment variables, redeploys and deletes node only, secrets unreachable by agent tools | 21 |
| [cloudflare](cloudflare/) | stable | none | Cloudflare API v4: accounts, zones, DNS records (agent create/update only for allowlisted names, delete node only), cache purge (node only), Workers with settings and deployments | 15 |
| [s3](s3/) | stable | none | Amazon S3 and S3-compatible storage (R2, MinIO) with built-in SigV4: list buckets and objects, metadata, downloads into an allowed directory, uploads, copies; agent tools read-only unless opted in, delete and presigned URLs node only | 8 |
| [dynamodb](dynamodb/) | stable | none | Amazon DynamoDB with built-in SigV4: list and describe tables, get, query, scan and batch-get with plain JSON or typed values, put/update (agents opt-in) and delete (node only) | 9 |
| [bigquery](bigquery/) | beta | none | Google BigQuery: datasets, tables and schemas, parameterised GoogleSQL with a bytes-billed cap on every query, free dry runs and paged typed results; agent tools run SELECT only (dry-run checked) unless opted in | 5 |
| [firestore](firestore/) | beta | none | Google Cloud Firestore: get, list and query documents (filters, ordering, collection groups) with plain JSON or typed values, create and update (agents opt-in), delete (node only) | 6 |
| [snowflake](snowflake/) | beta | none | Snowflake SQL API with key-pair JWT auth: statements with bindings, async polling and cancel, typed rows across result partitions; agent tools read-only (statement check, dedicated role) unless opted in | 4 |
| [trello](trello/) | beta | none | Trello: boards, lists, cards, comments, checklists, labels and members; agent writes only on boards in an allowlist, deletes node only | 23 |
| [asana](asana/) | beta | none | Asana: workspaces, projects, sections, tasks (list, search, create, update, complete, subtasks) and comments with a personal access token; agent tools assign only to me or user gids, deletes node only | 20 |
| [clickup](clickup/) | beta | none | ClickUp: workspaces, spaces, folders, lists, tasks (list, filter across a workspace, get, create, update), comments and time entries (read); task deletes are node only | 19 |
| [todoist](todoist/) | beta | none | Todoist API v1: projects, sections, tasks (filter, completed, create, Quick Add, update, move, complete, reopen), labels and comments; token fields stripped, deletes node only | 22 |
| [zoom](zoom/) | beta | none | Zoom (Server-to-Server OAuth): users, meetings (list, get, create, update; delete is node only), past meetings, instances and participants, cloud recordings; start links, recording links and passcodes hidden from agents | 14 |
| [calendly](calendly/) | beta | none | Calendly: current user, event types and open times, scheduled events and invitees, availability and busy times; single-use links and bookings are agent opt-in, cancel is node only | 16 |
| [dropbox](dropbox/) | beta | none | Dropbox: account, list and search files, metadata, download to a directory, upload up to 150 MB, folders, move/copy (agents: opt-in plus a path allowlist); delete, shared and temporary links node only | 17 |
| [onedrive](onedrive/) | beta | none | OneDrive via Microsoft Graph: browse, get by path, search, download to a directory, upload up to 250 MB, folders, rename/move/copy (agents: folder allowlist); sharing links, invites and deletes node only; download URLs never shown to agents | 17 |
| [twilio](twilio/) | beta | low | Twilio: send SMS/MMS and WhatsApp (paid), list and read messages and calls, outbound calls (node only), free and paid Lookup v2, balance; agent sends need an opt-in and an E.164 recipient allowlist | 13 |
| [vonage](vonage/) | beta | low | Vonage Messages API: SMS and WhatsApp text, image, templates and custom messages (paid), Number Insight (paid levels opt-in for agents) and balance; agent sends need an opt-in and an exact-number E.164 recipient allowlist | 7 |
| [fonnte](fonnte/) | experimental | **high** | Fonnte WhatsApp gateway (Indonesia): send messages and files to one number, validate numbers, device status and quota, groups; agent sends need an opt-in and an E.164 recipient allowlist, group sends and device actions are node only | 8 |
| [wablas](wablas/) | experimental | **high** | Wablas WhatsApp gateway (Indonesia, per-account *.wablas.com server): send text, images, documents and videos to one number, message reports, cancel, device info and quota; agent sends need an opt-in and an E.164 recipient allowlist | 8 |
| [line-messaging](line-messaging/) | beta | low | LINE Messaging API: push and reply messages (with retry keys), multicast and broadcast (node only), profiles, followers, groups and quota; agent pushes need an opt-in and a recipient id allowlist | 16 |
| [ffmpeg](ffmpeg/) | stable | none | Local media with the system ffmpeg: probe, convert (fixed format/codec/quality presets), trim, extract audio, thumbnails, resize, join, burn subtitles and GIFs; files in allowed directories only, protocol and demuxer whitelists, new output files only | 9 |
| [short-video](short-video/) | experimental | low | Short vertical videos (9:16, 15-60 s) from a niche JSON: OpenAI script, OpenAI or ElevenLabs voice, Whisper-timed word captions and motion graphics rendered with ffmpeg + libass (H.264/AAC 1080x1920, optional alpha overlay clips such as three-render 3D layers, also drawn per video from the niche's own scenes; free `preview` mode), published to YouTube Shorts, TikTok and Instagram Reels through the platforms' own APIs (or Composio); private/draft and dry run by default, agent publishing opt-in and private only, posting-time trigger, ready-made agents (en/id) | 6 |
| [three-render](three-render/) | experimental | none | 3D animation with three.js on the CPU: scene templates (3D text, product spin, logo reveal) plus parameters, duration, fps, size and colours rendered to mp4 or transparent webm/mov/PNG sequence (to overlay on short-video clips), one-frame PNG previews; no GPU, no network, no paid call; Linux only (private Xvfb + Mesa software GL, `npm run setup` after install), short-video overlay layers, pictures and output only in allowed directories | 3 |
| [social-publisher](social-publisher/) | experimental | low | Posts an MP4 to YouTube Shorts (Data API v3 resumable upload), TikTok (Content Posting API: inbox draft, SELF_ONLY or public Direct Post) and Instagram Reels (Graph API resumable upload) with your own apps; one-time OAuth connect command with a loopback redirect, tokens saved 0600 and refreshed on their own, private/draft and dry run by default, agent publishing opt-in and private only | 2 |
| [image-matting](image-matting/) | stable | none | Remove image backgrounds on this machine with U^2-Net and IS-Net on ONNX Runtime (Python, weights pinned by sha256): transparent PNG cutouts, a solid background or the mask, returned as graphrt workspace files | 1 |
| [garment-segment](garment-segment/) | stable | none | Cut each garment of the person in a photo out on its own, on this machine with OWLv2 and SlimSAM on ONNX Runtime (Python, weights pinned by sha256): one transparent PNG per category (hijab, hat, top, outerwear, dress, bottom, shoes, bag, or your own prompts) with its label, score and bounding box, returned as graphrt workspace files | 1 |
| [image-tools](image-tools/) | stable | none | Local images with sharp: metadata, resize, crop, rotate, convert (jpeg/png/webp/avif), compress, text or image watermarks and thumbnails; raster formats recognised by content, a decoded-pixel cap against decompression bombs, new output files only | 8 |
| [pdf-tools](pdf-tools/) | stable | none | Local PDFs with pdf-lib and pdfjs-dist, protected (encrypted) ones too: page count and metadata, text extraction, merge, extract or split pages, rotate, text watermark and images to PDF; parsing in a killable, heap-capped worker, page caps, new output files only | 8 |
| [excel-csv](excel-csv/) | stable | none | Local CSV/TSV and XLSX files: list sheets, read rows (sheet, A1 range, header row, row cap; formulas as values), write and convert; CSV-injection protection (only nodes may turn it off), zip-bomb check, new output files only | 4 |
| [document-templates](document-templates/) | stable | none | Invoices and other documents from templates, fully local: a ready-made invoice or your own layout template to PDF (pdfmake, bundled fonts, exact-decimal totals, IDR/USD formats), fillable PDF forms (protected ones too) and Word `.docx`/`.dotx` templates filled in, your logo, accent colour, title, language and hidden columns as plain options or saved once as a brand, your own copy of the invoice template to change, two ready-made invoice agents (English, Indonesian) that need no AI model; templates are data, never code; a check of an invoice's details before anything is made; results filed as `year/month/number.pdf`, running numbers used only once the PDF is saved (no gaps), nothing overwritten unless a node asks | 10 |
| [pptx-template](pptx-template/) | stable | none | Fill a PowerPoint template (.pptx) and keep its formatting: `{{key}}`, list and table marks, or a YAML template map for decks without marks (slides by text, boxes by text or position, table rows by label), one slide or a group of slides per item; QC flags for text that may overflow, [QC] fields, missing slides or boxes, table cells changed vs the template; new output files only (nodes may overwrite), and `read` takes a deck's texts back out with the same map | 2 |
| [ocr-tesseract](ocr-tesseract/) | stable | none | OCR with the system Tesseract: text, hOCR or TSV from images or PDF pages (via poppler's pdftoppm) in allowed directories, installed-language and page-segmentation choices; inputs checked by content, argument arrays, timeouts | 2 |
| [qr-code](qr-code/) | stable | none | QR codes: generate PNG or SVG files (error correction, size, colours) and decode QR/Micro QR codes from local images (zxing-wasm loaded from node_modules, never a CDN); pixel cap, new output files only | 2 |
| [docusign](docusign/) | beta | none | DocuSign eSignature: send files or templates for signature, follow status, list envelopes and templates, download signed documents and cancel; sending and cancelling need opt-ins and approved recipients for agents | 11 |
| [dropbox-sign](dropbox-sign/) | beta | none | Dropbox Sign (HelloSign) e-signature: send files or templates, list requests and templates, check status, download signed documents and cancel; sending and cancelling need opt-ins and approved recipients for agents | 9 |
| [accurate](accurate/) | beta | none | ACCURATE Online accounting (Indonesia): sales and purchase invoices, orders, customer payments, customers, suppliers, items and chart of accounts; saving customers and invoices needs an opt-in for agents | 19 |
| [talenta](talenta/) | beta | none | Mekari Talenta HR (read only): employees, branches, attendance, leave, overtime, timesheets and the turnover report; payroll and salary data are not offered | 9 |
| [freshdesk](freshdesk/) | beta | none | Freshdesk: tickets, conversations, search, contacts, companies and agents; ticket changes and replies to the customer need opt-ins for agents | 13 |
| [zendesk](zendesk/) | beta | none | Zendesk Support: tickets, conversations, search, users and organizations; ticket changes and replies to the customer need opt-ins for agents | 12 |
| [quickbooks](quickbooks/) | beta | none | QuickBooks Online accounting: company info, query, invoices, customers, suppliers, bills, items, accounts and five reports; creating invoices and customers needs an opt-in for agents | 16 |
| [xero](xero/) | beta | none | Xero accounting: invoices and bills, contacts, chart of accounts, payments, bank transactions, items and profit and loss, balance sheet, trial balance and aged receivables reports (agent writes need an opt-in) | 18 |
| [reconcile](reconcile/) | stable | none | Bank reconciliation, offline: match bank statement rows to invoices or ledger rows by amount, date and reference, list the unmatched and find double entries | 2 |
| [kpi-analytics](kpi-analytics/) | stable | none | KPI maths for reports, offline: this period vs last, target status with traffic light and pace, series summary, unusual numbers, ABC (Pareto) ranking | 5 |
| [forecast](forecast/) | stable | none | Sales and demand forecast from past numbers, offline: moving average, trend, Holt and seasonal methods compared on your own history, with a likely range and accuracy | 1 |
| [id-formats](id-formats/) | stable | none | Indonesian data formats, offline: amount in words (terbilang), Rupiah formatting, +62 phone cleanup, NPWP format check and NIK structure (batch up to 1000) | 5 |
| [id-tax](id-tax/) | stable | none | Indonesian tax calculators, offline: PPN, PPh 23 / 4(2) / final withholding, monthly UMKM final tax with the Rp500 million exemption, and invoice totals with PPN | 4 |
| [finance-calc](finance-calc/) | stable | none | Business money maths, offline: loan installments (annuity, flat, declining) with the real yearly cost, price and margin, break-even, NPV/IRR/payback, cash runway and growth rate | 6 |
| [ui-render](ui-render/) | stable | none | Rich visual output for agents: Adaptive Cards (inputs, buttons that answer ask-me-first steps), bar/line/area/pie/donut charts, tables, KPI tiles and Mermaid diagrams as validated graphrt UI blocks; tools give the model a summary only, no network, no files | 5 |
| [hubspot](hubspot/) | beta | none | HubSpot CRM (API 2026-09, private app token): contacts, companies, deals, tickets and other objects (list, get, search, create, update), associations, timeline notes, properties, pipelines, owners; archiving and association removal are node only, agent api_request limited to CRM read paths | 15 |
| [salesforce](salesforce/) | beta | none | Salesforce REST API (one org, refresh-token or client-credentials OAuth): SOQL queries with batch paging, SOSL search, records get/create/update/upsert by external id, describe, limits, updated/deleted ids; deletes are node only | 17 |
| [zoho-crm](zoho-crm/) | beta | none | Zoho CRM API v8 (any data center, auto-refreshed OAuth): list, get, search and COQL-query records, related records, insert/update/upsert (no workflow triggers by default), modules, fields, users; deletes are node only | 15 |
| [mailchimp](mailchimp/) | beta | low | Mailchimp Marketing API: audiences, members and tags by email (subscriber hash computed), member search, campaigns, content and reports; agent member writes need an opt-in, campaign send/schedule and member deletes are node only | 23 |
| [brevo](brevo/) | beta | low | Brevo API v3: contacts and lists, transactional email with templates and delivery events, campaigns; agent sends need an opt-in and an optional recipient allowlist, contact writes an opt-in, deletes and campaign sends are node only | 19 |
| [sendgrid](sendgrid/) | beta | low | Twilio SendGrid v3: send email from simple fields or dynamic templates (global or EU host), templates, global stats, suppression lists and unsubscribe groups; agent sends need an opt-in and an optional recipient allowlist, raw sends are node only | 12 |
| [resend](resend/) | beta | low | Resend: send email with Idempotency-Key retries (html/text or templates, scheduling, tags), sent emails, reschedule, domains with DNS records; agent sends need an opt-in and an optional recipient allowlist, batch sends and cancel are node only | 9 |
| [typeform](typeform/) | beta | none | Typeform: forms, responses with filters and token paging, insights and workspaces (US/EU data centers); form creation behind an opt-in, deletes node only, agent api_request limited to read paths | 11 |
| [google-forms](google-forms/) | beta | none | Google Forms: read forms and responses (paged, timestamp filters), create forms, batch edits and publish/close behind opt-ins, Pub/Sub watches node only (OAuth or service account) | 11 |
| [google-analytics](google-analytics/) | beta | none | Google Analytics 4 (read-only): reports with plain dimension/metric names, realtime, pivot and batch reports, metadata and compatibility, accounts, properties and data streams (OAuth or service account) | 11 |
| [pipedrive](pipedrive/) | beta | none | Pipedrive CRM (API v2/v1, API token, optional company domain): persons, organizations, deals and activities (list, get, search, create, update), pipelines, stages and notes; deletes are node only, agent api_request limited to CRM read paths | 32 |
| [biteship](biteship/) | beta | none | Biteship Indonesian shipping: courier rates, couriers, area search, order tracking and public waybill tracking; booking and cancelling orders node only | 10 |
| [rajaongkir](rajaongkir/) | beta | none | RajaOngkir by Komerce (current API): Indonesian shipping cost quotes (domestic, by district, international), destination search and waybill tracking | 11 |
| [shipper](shipper/) | beta | none | Shipper.id logistics API v3: locations, domestic rates, orders with tracking and labels; creating and cancelling orders and pickups node only | 15 |
| [web-search](web-search/) | beta | low | Provider-agnostic web and news search through Tavily, Brave Search or SerpAPI (provider and key from env; paid per query, never retried after an unknown outcome) | 2 |
| [news-api](news-api/) | beta | none | NewsAPI.org: search news articles and blogs, top headlines by country, category or source, and news sources | 4 |
| [wikipedia](wikipedia/) | stable | none | Wikipedia in any language (no API key): search, page summaries, plain-text content (capped), media lists, nearby pages and language links | 7 |
| [coingecko](coingecko/) | stable | none | CoinGecko crypto data (public, Demo or Pro key): prices, ranked markets, coin details, market charts, OHLC, search, trending, categories and global stats | 15 |
| [currency-rates](currency-rates/) | stable | none | Exchange rates from Frankfurter (ECB and other central banks, no API key): latest, historical, time series, pair rates and amount conversion | 9 |
| [google-maps-platform](google-maps-platform/) | beta | none | Google Maps Platform (billed per call; cheap default field masks, never retried after an unknown outcome): Places (New) text and nearby search, details, autocomplete, photos; Geocoding v4; Routes routes and matrices (agent matrices capped) | 9 |
| [stripe](stripe/) | beta | none | Stripe API: customers, PaymentIntents, payment links, draft invoices, products and prices, charges, balance, subscriptions; agent PaymentIntents capped by amount and currency, confirm/capture/refund/finalize node only | 35 |
| [midtrans](midtrans/) | stable | none | Midtrans (sandbox/production): Snap payment pages (agent use capped by amount) and Core API transaction status; cancel, expire, refund, approve/deny and capture node only | 11 |
| [xendit](xendit/) | beta | none | Xendit: invoices (hosted payment pages; agent use capped by amount and currency), payment requests v3, balance, transactions; refunds, payouts and invoice expiry node only | 13 |
| [paypal](paypal/) | beta | none | PayPal REST (sandbox/live): orders (agent use capped by amount and currency), captures, refunds, draft invoices, balances and transactions; capture, refunds, invoice sending and payouts node only | 19 |
| [shopify](shopify/) | beta | none | Shopify Admin GraphQL (2026-10): shop, products, orders, customers, locations and inventory levels; product writes agent opt-in, inventory adjustments, order edits, refunds and cancellations node only | 15 |
| [woocommerce](woocommerce/) | beta | none | WooCommerce REST v3 (https store): products, variations, orders, customers; product updates and on-hold status agent opt-in (no prices, stock, completion, cancels or refunds), refunds node only | 12 |
| [lazada](lazada/) | experimental | low | Lazada Open Platform (signed, regional gateway): seller, products, orders and order items; price, stock, pack and ready-to-ship node only | 12 |
| [bmkg](bmkg/) | stable | none | BMKG open data (no API key): latest, M5.0+ and felt earthquakes with shakemaps, 3-day village weather forecasts by adm4 code, nowcast weather warnings (credit BMKG as the source) | 7 |
| [libur-nasional](libur-nasional/) | stable | none | Indonesian public holidays and cuti bersama (2011 to next year, cached): list, check a date, next holidays, working-day counts (no API key) | 5 |
| [bps](bps/) | beta | none | BPS (Statistics Indonesia) Web API: domains, subjects, variables and dynamic data, static tables, strategic indicators, export/import, press releases, publications, search, glossary and KBLI/KBKI (free API key) | 22 |
| [wilayah-indonesia](wilayah-indonesia/) | stable | none | Indonesian administrative regions with Kemendagri codes: provinces, regencies/cities, districts and villages, parent lookups with full addresses and name search (no API key, cached dataset) | 6 |
| [supabase](supabase/) | stable | none | Supabase Data API (PostgREST) and Storage: select rows with safely quoted structured filters, insert/upsert/update and RPC (agents opt-in), file list/download/upload; deletes and signed URLs node only | 16 |
| [clickhouse](clickhouse/) | stable | none | ClickHouse HTTP interface: read-only parameterised queries (readonly=1, time and result caps), databases, tables and columns, JSONEachRow inserts (agents opt-in); DDL/DROP via a node-only execute | 8 |
| [elasticsearch](elasticsearch/) | stable | none | Elasticsearch: Query DSL search, count and ES\|QL, get/multi-get documents, cluster health, indices and mappings (ApiKey or basic); agent writes need an opt-in, deletes and bulk are node only, system indices are off limits for agents | 16 |
| [neo4j](neo4j/) | stable | none | Neo4j Cypher over the HTTP Query API v2: read queries in read transactions with an agent statement guard (no LOAD CSV/APOC/dbms), schema, nodes by elementId; writes need an opt-in for agents, deletes are node only | 11 |
| [weaviate](weaviate/) | stable | none | Weaviate: near-text, vector, hybrid and BM25 search with filters (GraphQL built from validated arguments), counts, objects and schema; agent writes and raw GraphQL need opt-ins, deletes are node only | 14 |
| [pinecone](pinecone/) | beta | none | Pinecone vector database (API 2026-07): indexes, stats, namespaces, query/fetch/list vectors, document search on validated *.pinecone.io index hosts; agent upserts need an opt-in, deletes are node only | 21 |
| [qdrant](qdrant/) | stable | none | Qdrant (Cloud or self-hosted): collections, universal query (vector, hybrid, recommend, groups), scroll, retrieve, count, facets; agent writes need an opt-in, deletes are node only | 17 |
| [chroma](chroma/) | stable | none | Chroma HTTP API v2 (local or Chroma Cloud, one database per config): collections, get/query/search records; agent adds and upserts need an opt-in, deletes are node only | 16 |
| [local-files](local-files/) | stable | none | Local files in allowed directories: list, stat, read (UTF-8 or base64, capped with `truncated`), search by name glob or plain-text content, and staged writes that never overwrite unless a node asks; realpath checks, no FIFOs/devices/hard links, agent writes opt-in, deletes node only | 7 |
| [rss-reader](rss-reader/) | stable | none | RSS 2.0, RSS 1.0, Atom and JSON Feed: fetch from public https URLs (redirect hops checked, size cap) or parse given text into one normalised item shape, with `since` and item limits; strict XML parser without DTDs or entity expansion | 2 |
| [youtube-transcript](youtube-transcript/) | beta | low | YouTube captions via the official Data API only: list a video's caption tracks and download one as timed segments and text (videos the account can edit; no scraping, see its README), or parse VTT/SRT you already have | 3 |
| [sftp](sftp/) | stable | none | SFTP (ssh2) with a pinned host key and env-only, redacted credentials: list, stat and read remote files inside `SFTP_ROOT`, download to an allowed local directory, staged uploads that never overwrite unless a node asks; agent writes opt-in, deletes node only, timeouts | 7 |
| [macos-notifications](macos-notifications/) | stable | none | Local macOS notifications (title, subtitle, message, system sound) via `/usr/bin/osascript` with a constant script and the text as separate arguments (no script injection); agent calls rate limited | 1 |
| [file-watcher](file-watcher/) | stable | none | Notice added, modified and removed files in allowed directories by polling: snapshot to a self-contained cursor, list changes since a cursor, or wait up to 5 minutes for the next change; bounded, read-only, never follows symlinks | 3 |
| [shell-exec](shell-exec/) | stable | none | **Dangerous:** run allowlisted local executables with argument arrays (never a shell) in allowed directories, with a clean environment, timeouts that kill the whole process group, output caps and secret redaction; for workflow nodes, agents only for exact paths and argument patterns allowed by `SHELL_EXEC_TOOL_RULES` | 1 |
| [meeting-notes](meeting-notes/) | stable | none | Meeting notes on this computer (Linux, PipeWire): notice a meeting app on the microphone, record your microphone and the computer's sound as two tracks after a workflow asks, auto-stop when the meeting ends, transcribe locally with whisper.cpp (downloaded on first use, SHA-256 pinned) skipping silence; triggers `meeting_detected` and `meeting_recorded`; recording and transcription node only | 7 |
| [google-search-console](google-search-console/) | beta | none | Google Search Console API v1: search analytics (clicks, impressions, CTR, position by query/page/country/device/date, row paging), URL inspection, sites and sitemaps (OAuth or service account; read scope unless writing); sitemap submit and site add agent opt-in, removals node only | 11 |
| [hunter](hunter/) | beta | medium | Hunter.io API v2 (key in header): domain search, email finder and verifier, person/company enrichment (credits; never retried after an unknown outcome), free email count, company discovery and account, leads and leads lists; agent lead writes need an opt-in, deletes node only, agent api_request limited to free read paths | 19 |
| [apollo](apollo/) | beta | medium | Apollo.io API: People API Search (free) and organization search, person and company enrichment (credits; never retried after an unknown outcome), contacts, accounts and sequences; agent bulk enrichment and contact writes need opt-ins, sequence enrolment and webhook enrichment node only, agent api_request limited to CRM read paths | 18 |
| [zerobounce](zerobounce/) | beta | low | ZeroBounce email validation API v2 (default, US or EU host; key redacted): validate one address (credits; never retried after an unknown outcome), batches of up to 100 (agent opt-in), credits and usage; bulk file upload, status, result download and delete node only with file directory allowlists | 9 |
| [qontak](qontak/) | experimental | low | Mekari Qontak (Mekari API HMAC or bearer tokens): WhatsApp template sends (agent opt-in + exact E.164 recipient allowlist, never retried), templates, channels, rooms and broadcast logs; CRM contacts, companies, deals, tasks, notes and pipelines (agent writes opt-in, deletes node only) | 39 |
| [meta-ads](meta-ads/) | beta | low | Meta Marketing API: ad accounts, campaigns, ad sets, ads, creatives, insights and async reports, Lead Ads forms and leads (opt-in); agent pause/activate and capped budget changes after opt-in, creates and deletes node only | 22 |
| [tiktok-ads](tiktok-ads/) | beta | low | TikTok API for Business (Marketing API v1.3): advertiser info, campaigns, ad groups, ads, integrated reports, Instant Form leads (opt-in); agent enable/disable and capped budget changes after opt-in, creates and deletes node only | 22 |
| [google-ads](google-ads/) | beta | low | Google Ads API v26 (REST, OAuth or service account): accessible customers, GAQL search and searchStream (SELECT only), campaign/keyword/search-term reports; agent pause/enable and capped budget changes after opt-in, other mutates node only | 16 |
| [telegram-bot](telegram-bot/) | stable | low | Telegram Bot API: read updates by long polling, send messages, photos and documents, edit and delete messages, answer button presses, manage the webhook | 16 |
| [open-meteo](open-meteo/) | stable | none | Open-Meteo weather (no API key): place search for coordinates and forecasts with current, hourly and daily values; the reference [declarative plugin](docs/declarative-plugins.md) | 3 |
| [upwork](upwork/) | beta | low | MCP server preset (no code): Upwork's official MCP server with OAuth sign-in in the desktop app, for freelancers (jobs, proposals) and clients (job posts, applicants); only find/get/list/search tools run without asking, plus a builder guide and templates | MCP |
| [business-templates](business-templates/) | stable | none | Starter prompts in Indonesian for business people (no code, no credentials): monthly report, ad campaign recap, data quality check, customer feedback summary, release notes and posts, weekly content calendar; appear on the New agent screen | 0 |

Plugins that drive a browser (browser-automation, google-maps-scraper, web-browser, whatsapp-web) need Chromium for Playwright, and
some local tools need a system binary (for example ffmpeg or tesseract); each plugin's README says what it needs.

## Skills
Besides plugins, the catalog offers **agent skills**: instructions (a `SKILL.md` in the
[Agent Skills](https://agentskills.io/specification) format) that an agent loads only when a task needs them. They
are text only, run no code and ask for no tools unless listed. The starter skills are written in Indonesian, for
business teams and small businesses in Indonesia. Sources are in [`skills/`](skills/); see
[docs/skills.md](docs/skills.md) to add one.

| Skill | What it helps an agent do | Tools |
|-------|---------------------------|-------|
| [balas-komplain-pelanggan](skills/balas-komplain-pelanggan/SKILL.md) | Reply to a customer complaint calmly, with a concrete next step and a note of what needs approval | none |
| [kebijakan-refund](skills/kebijakan-refund/SKILL.md) | Judge a refund, return or exchange request against the shop's policy and draft the decision | none |
| [ringkasan-rapat](skills/ringkasan-rapat/SKILL.md) | Turn meeting notes or a transcript into decisions and follow-ups with an owner and a due date | none |
| [surat-penawaran](skills/surat-penawaran/SKILL.md) | Write a quotation with scope, price table, payment terms and validity | none |
| [tagih-pembayaran](skills/tagih-pembayaran/SKILL.md) | Remind a customer of an unpaid invoice, politely and with rising firmness | none |

## Plugin status
Every plugin has a maturity label and a Terms-of-Service risk rating in [`plugin-status.json`](plugin-status.json),
with the reason for each. The table above, the status line in each plugin README and the release catalog
(`status`, `status_reason`, `tos_risk`) all come from that file.

| Status | Meaning |
|--------|---------|
| `stable` | Verified end to end with real use: local plugins whose live run exercised the real behaviour, public no-auth APIs read live, and database clients run against real servers |
| `beta` | Official API, reviewed and unit-tested with fakes, but checked live only with invalid credentials (no real account yet). Most plugins are here |
| `experimental` | Unofficial or reverse-engineered access, scraping, automation that risks the account, or important parts (such as request signing) not yet verified against the live service |

| ToS risk | Meaning |
|----------|---------|
| `none` | Used as the provider intends under its standard developer terms |
| `low` | Official API, but its content, messaging, spam or personal-data rules can be broken by careless use |
| `medium` | The provider's automation or data-protection rules restrict what agents commonly do with it; read the notes |
| `high` | The access itself is against the provider's terms, or its terms forbid the automation the plugin enables: accounts can be banned. The README has a warning and names the official alternative |

The sources and mitigations behind each rating are in [docs/tos-audit.md](docs/tos-audit.md).

## Documentation
| Document | What it covers |
|----------|----------------|
| [CONTRIBUTING.md](CONTRIBUTING.md) | Adding or changing a plugin: agent-safety checklist, tests, required files, review and releases |
| [docs/declarative-plugins.md](docs/declarative-plugins.md) | Writing a REST plugin as a declarative definition (`defineRestPlugin`) |
| [docs/catalog.md](docs/catalog.md) | Release tarballs, the signed catalog format, minimum app and Graphrt versions |
| [docs/skills.md](docs/skills.md) | Adding and releasing agent skills |
| [docs/parallel-workers.md](docs/parallel-workers.md) | Running web, Android and iOS workers in parallel and limiting concurrency ([Indonesian](docs/parallel-workers.id.md)) |
| [docs/community-plugins.md](docs/community-plugins.md) | Publishing a third-party plugin in the catalog |
| [docs/icons.md](docs/icons.md) | Plugin icons, their sources and licences |
| [docs/tos-audit.md](docs/tos-audit.md) | Terms-of-Service review behind each `tos_risk` |
| [qa-tracking/README.md](qa-tracking/README.md) ([Indonesia](qa-tracking/README.id.md)) | A workflow, not a plugin: GA4 event QA for the web from a Notion tracking plan (notion-api, state-store, browser-automation, slack), run with plain `graphrt run` |
| [wasm/README.md](wasm/README.md) | WebAssembly builds and when to pick them |
| [Graphrt plugin docs](https://github.com/Graphrt/graphrt/blob/main/docs/plugins.md) | How Graphrt loads, installs and runs plugins |

Design notes and API research are in [`docs/superpowers/`](docs/superpowers/).

## Development
Requires Node.js 20 or newer.

```bash
npm ci                                  # root tooling (icon sources)
scripts/install-plugin-dependencies.sh  # npm dependencies of the plugins that have them
npm run check                           # generated files are in sync
npm test                                # every plugin's tests and the repository tooling tests
```

- **Shared library:** the API plugins share `shared/lib`: an HTTP client with safe retries, an origin guard and
  token redaction, plus argument validation, the operation runner, polling and `api_request`.
- **Generated files:** `npm run sync` copies `shared/lib` into each plugin's `lib/shared/`, regenerates each
  `graphrt-plugin.json` and `OPERATIONS.md` from `definition.mjs`, and writes the labels from `plugin-status.json`
  into the READMEs. Never edit those generated files (or the README status lines) by hand; `npm test` fails when
  they are out of date.
- **Icons:** `npm run icons` regenerates each `<plugin>/icon.svg` from `icons.json`; see
  [docs/icons.md](docs/icons.md).
- **Running a workflow against your working tree:** `graphrt run <workflow.yaml> --plugins .` loads every plugin
  in this checkout.
- **Releases:** `npm run pack:plugins [name...]` builds tarballs and the catalog files into `dist/`,
  `npm run verify:plugins dist/*.tar.gz` checks them, and `npm run publish:plugins` (also run by
  [`release.yml`](.github/workflows/release.yml) on a `<name>-v<version>` tag) creates the missing releases and
  refreshes the catalog. A published release is never changed, so bump the version to ship a change. Details:
  [CONTRIBUTING: Releases](CONTRIBUTING.md#releases) and [docs/catalog.md](docs/catalog.md).
- **Local CI:** `npm run ci:local` runs the CI job in a clean Linux container (needs Docker).

## Contributing
Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For a new plugin, check the
[plugin table](#plugins) for an existing one first and open an issue for large plugins. Questions:
[hello@graphrt.com](mailto:hello@graphrt.com).

## License
Apache-2.0, see [LICENSE](LICENSE).

Plugin icons are brand marks from [Simple Icons](https://simpleicons.org) (CC0) and glyphs from
[Lucide](https://lucide.dev) (ISC, see [LICENSES/lucide.txt](LICENSES/lucide.txt)). Brand names and marks belong to
their owners and are used only to identify the service each plugin integrates with; see [docs/icons.md](docs/icons.md).
