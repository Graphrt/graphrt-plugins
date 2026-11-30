/**
 * YouTube Shorts through the YouTube Data API v3 (checked against the docs, 2026-11):
 *
 *   1. POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status with the
 *      video resource as JSON and X-Upload-Content-Length / X-Upload-Content-Type; the session URI comes back in
 *      the Location header.
 *   2. PUT the bytes to the session URI in 8 MiB chunks (multiples of 256 KiB) with Content-Range. 308 means "more"
 *      (its Range header says what arrived), 200/201 is the finished video resource. After a network error or a
 *      500/502/503/504 the plugin asks how far the upload got (an empty PUT with `Content-Range: bytes * /size`)
 *      and goes on from there. A 404 means the session expired; nothing was published.
 *
 * A vertical video up to 3 minutes is shown as a Short. `privacyStatus` is private unless the post is public;
 * `selfDeclaredMadeForKids` is false and `containsSyntheticMedia` follows the post's `aiGenerated`.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { authorizedRequest } from "./social-credentials.mjs";
import { assertHttpsHost, httpError, sendHttp } from "./social-http.mjs";
import { buildPostText, PRIVATE_MEANS, WHERE_TO_LOOK } from "./social-post.mjs";

export const YOUTUBE_UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";
export const YOUTUBE_API_URL = "https://www.googleapis.com/youtube/v3";
export const YOUTUBE_CHUNK_BYTES = 8 * 1024 * 1024;
const SERVICE = "YouTube";
const CHUNK_TIMEOUT_MS = 300000;
const MAX_UPLOAD_FAILURES = 5;
const RESUMABLE_STATUSES = new Set([500, 502, 503, 504]);

/**
 * The video resource sent with the upload.
 *
 * @param post - Post (see social-post.mjs) (object)
 * @returns `{snippet, status}` (object)
 */
export function buildYouTubeMetadata(post) {
  const text = buildPostText("youtube", post);
  return {
    snippet: { title: text.title, description: text.text, tags: post.hashtags.map((tag) => tag.replace(/^#/, "")), categoryId: post.youtubeCategoryId ?? "22" },
    status: { privacyStatus: post.visibility === "public" ? "public" : "private", selfDeclaredMadeForKids: false, containsSyntheticMedia: post.aiGenerated === true },
  };
}

/**
 * The requests a publish would send, for the dry run.
 *
 * @param post - Post (object)
 * @param video - `{fileName, sizeBytes}` (object)
 * @returns `{requests: [{method, url, body}]}` (object)
 */
export function planYouTube(post, video) {
  return { requests: [
    { method: "POST", url: `${YOUTUBE_UPLOAD_URL}?uploadType=resumable&part=snippet,status`, body: buildYouTubeMetadata(post) },
    { method: "PUT", url: "<the upload session from the answer's Location header>", body: `<${video.fileName}, ${video.sizeBytes} bytes, in ${YOUTUBE_CHUNK_BYTES / 1048576} MiB chunks>` },
  ] };
}

/**
 * Uploads one video.
 *
 * @param context - `{tokens, fetchImpl, sleep, fileSystem}` (object)
 * @param request - `{video: {path, fileName, sizeBytes}, post, signal}` (object)
 * @returns Outcome `{platform, status, visibility, id, url, note}` (Promise<object>)
 */
export async function publishYouTube(context, { video, post, signal }) {
  if (!(video.sizeBytes > 0)) throw new PluginError("The video file is empty", { kind: "invalid_input" });
  const metadata = buildYouTubeMetadata(post);
  const { answer } = await authorizedRequest(context, "youtube", {
    service: SERVICE, signal, isRead: true, // starting a session posts nothing, so it may be repeated
    build: (accessToken) => ({
      url: `${YOUTUBE_UPLOAD_URL}?uploadType=resumable&part=snippet,status`, method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=UTF-8", "x-upload-content-length": String(video.sizeBytes), "x-upload-content-type": "video/mp4" },
      body: JSON.stringify(metadata),
    }),
    toError: youtubeError,
  });
  const location = answer.headers.get("location");
  if (!location) throw new PluginError("YouTube did not return an upload session; nothing was uploaded", { kind: "api_error", retryable: true });
  const sessionUrl = assertHttpsHost(location, ["www.googleapis.com"], "YouTube upload session").toString();
  const resource = await uploadInChunks(context, { sessionUrl, video, signal });
  const id = typeof resource?.id === "string" ? resource.id : null;
  if (!id) throw new PluginError(`YouTube finished the upload but returned no video id; check ${WHERE_TO_LOOK.youtube}`, { kind: "api_error" });
  const isPublic = post.visibility === "public";
  return {
    platform: "youtube", status: isPublic ? "published" : "uploaded", visibility: post.visibility, id,
    url: `https://youtube.com/shorts/${encodeURIComponent(id)}`,
    note: isPublic ? `posted publicly; see ${WHERE_TO_LOOK.youtube}` : PRIVATE_MEANS.youtube,
  };
}

async function uploadInChunks(context, { sessionUrl, video, signal }) {
  const handle = await context.fileSystem.open(video.path, "r");
  try {
    let offset = 0;
    let failures = 0;
    for (;;) {
      const length = Math.min(YOUTUBE_CHUNK_BYTES, video.sizeBytes - offset);
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await handle.read(bytes, 0, length, offset);
      if (bytesRead !== length) throw new PluginError("The video file changed while it was uploaded; nothing was published", { kind: "invalid_input" });
      const range = `bytes ${offset}-${offset + length - 1}/${video.sizeBytes}`;
      const step = await sendUploadStep(context, sessionUrl, { "content-type": "video/mp4", "content-range": range }, bytes, signal);
      if (step.done) return step.done;
      if (step.nextOffset !== undefined) {
        offset = step.nextOffset;
        failures = 0;
        continue;
      }
      failures += 1;
      if (failures > MAX_UPLOAD_FAILURES) {
        throw new PluginError(`The YouTube upload kept failing (${step.reason}); nothing was published. It may show as an unfinished upload in ${WHERE_TO_LOOK.youtube}`, { kind: "network_error", retryable: true });
      }
      await context.sleep(Math.min(1000 * 2 ** failures, 30000), signal);
      const status = await sendUploadStep(context, sessionUrl, { "content-range": `bytes */${video.sizeBytes}` }, undefined, signal);
      if (status.done) return status.done;
      if (status.nextOffset !== undefined) offset = status.nextOffset;
    }
  } finally {
    await handle.close();
  }
}

// One PUT to the session: `{done: resource}`, `{nextOffset}` (308), or `{reason}` for a failure worth resuming.
async function sendUploadStep(context, sessionUrl, headers, body, signal) {
  const { record, accessToken } = await context.tokens.get("youtube", { signal });
  const secrets = context.tokens.secretsOf(record);
  let answer;
  try {
    answer = await sendHttp({
      fetchImpl: context.fetchImpl, url: sessionUrl, method: "PUT", signal, secrets, service: SERVICE, timeoutMs: CHUNK_TIMEOUT_MS,
      // 308 Resume Incomplete is not a redirect (no Location), but fetch's "error" mode refuses every 308.
      redirect: "manual",
      // fetch sets Content-Length itself (0 for the empty status query).
      headers: { authorization: `Bearer ${accessToken}`, ...headers }, body: body ?? Buffer.alloc(0),
    });
  } catch (sendError) {
    if (sendError.kind === "network_error") return { reason: sendError.message };
    throw sendError;
  }
  if (answer.status === 200 || answer.status === 201) return { done: answer.json };
  if (answer.status === 308) return { nextOffset: nextOffsetFromRange(answer.headers.get("range")) };
  if (RESUMABLE_STATUSES.has(answer.status)) return { reason: `HTTP ${answer.status}` };
  if (answer.status === 401) {
    await context.tokens.get("youtube", { staleToken: accessToken, signal });
    return { reason: "the access token expired during the upload" };
  }
  if (answer.status === 404 || answer.status === 410) throw new PluginError("The YouTube upload session expired; nothing was published. Try again", { kind: "api_error", retryable: true });
  throw youtubeError(answer, secrets) ?? httpError({ service: SERVICE, status: answer.status, secrets });
}

/**
 * The next byte to send after a 308, from its Range header ("bytes=0-524287"); 0 when it has none.
 *
 * @param range - Range header (string, optional)
 * @returns Offset (number)
 */
export function nextOffsetFromRange(range) {
  const match = /bytes=\d+-(\d+)/.exec(range ?? "");
  return match ? Number(match[1]) + 1 : 0;
}

/**
 * Maps a YouTube error answer to a PluginError, or null for a success.
 *
 * @param answer - From sendHttp (object)
 * @param secrets - Values to redact (string[])
 * @returns PluginError or null
 */
export function youtubeError(answer, secrets = []) {
  if (answer.ok) return null;
  const error = answer.json?.error ?? {};
  const reason = error.errors?.[0]?.reason ?? error.status ?? "";
  const detail = [reason, error.message].filter(Boolean).join(": ");
  if (["quotaExceeded", "rateLimitExceeded", "uploadLimitExceeded", "userRateLimitExceeded"].includes(reason)) {
    return httpError({ service: SERVICE, status: answer.status, detail: `${detail} (YouTube's daily quota or upload limit; try tomorrow)`, secrets, kind: "rate_limited", retryable: false });
  }
  if (reason === "youtubeSignupRequired") return httpError({ service: SERVICE, status: answer.status, detail: `${detail} (the connected Google account has no YouTube channel yet)`, secrets, kind: "setup_required" });
  return httpError({ service: SERVICE, status: answer.status, detail, secrets });
}

/**
 * Checks the YouTube connection: the token works and names a channel.
 *
 * @param context - `{tokens, fetchImpl, sleep}` (object)
 * @param signal - AbortSignal (optional)
 * @returns `{account, problems, notes}` (Promise<object>)
 */
export async function checkYouTube(context, signal) {
  const problems = [];
  const notes = [];
  const { answer, record } = await authorizedRequest(context, "youtube", {
    service: SERVICE, signal, isRead: true,
    build: (accessToken) => ({ url: `${YOUTUBE_API_URL}/channels?part=snippet&mine=true`, headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } }),
    toError: youtubeError,
  });
  const channel = answer.json?.items?.[0];
  if (!channel) problems.push("the connected Google account has no YouTube channel");
  if (record.scope && !record.scope.includes("youtube.upload")) problems.push("the connection lacks the youtube.upload scope; connect youtube again");
  notes.push("API uploads count against the project's YouTube quota; videos stay private unless a workflow step posts publicly");
  return { account: channel ? { id: channel.id, name: channel.snippet?.title ?? "" } : null, problems, notes };
}
