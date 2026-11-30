/**
 * TikTok through the Content Posting API (open.tiktokapis.com/v2, checked against the docs, 2026-11):
 *
 *   draft      POST /post/publish/inbox/video/init/ (scope video.upload): the video lands in the creator's TikTok
 *              inbox and they finish and post it in the app. The default for "private".
 *   self_only  POST /post/publish/video/init/ (Direct Post, scope video.publish) with privacy_level SELF_ONLY:
 *              posted, visible only to the creator. Chosen with the private mode "self_only".
 *   public     Direct Post with PUBLIC_TO_EVERYONE. Only for an app TikTok has audited: an unaudited app may post
 *              SELF_ONLY only, from at most 5 accounts a day, each of which must be private while it posts.
 *
 * A direct post first asks creator_info (POST /post/publish/creator_info/query/) which privacy levels the account
 * offers and refuses a level it does not offer, with the reason, instead of letting the post fail. Comments, duets
 * and stitches stay off unless the post allows them (TikTok's posting guidelines want them off by default).
 * The bytes are PUT to the returned upload_url (a *.tiktokapis.com host) in chunks: one chunk up to 64 MiB, else
 * 10 MiB chunks with the remainder in the last. Then /post/publish/status/fetch/ is polled until TikTok is done.
 * TikTok reports errors in the body (`error.code` other than "ok"), also on HTTP 200.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { authorizedRequest } from "./social-credentials.mjs";
import { assertHttpsHost, httpError, sendHttp } from "./social-http.mjs";
import { buildPostText, WHERE_TO_LOOK } from "./social-post.mjs";

export const TIKTOK_API_URL = "https://open.tiktokapis.com/v2";
export const TIKTOK_PRIVATE_MODES = Object.freeze(["draft", "self_only"]);
export const TIKTOK_UPLOAD_HOSTS = Object.freeze([".tiktokapis.com"]);
const SERVICE = "TikTok";
const SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 300000;
const CHUNK_ATTEMPTS = 3;
const STATUS_POLL_MS = 5000;
const STATUS_POLLS = 48;

const ERROR_KINDS = Object.freeze({
  access_token_invalid: "auth_error",
  scope_not_authorized: "permission_denied",
  unaudited_client_can_only_post_to_private_accounts: "permission_denied",
  spam_risk_user_banned_from_posting: "permission_denied",
  url_ownership_unverified: "permission_denied",
  privacy_level_option_mismatch: "invalid_input",
  invalid_param: "invalid_input",
  spam_risk_too_many_posts: "rate_limited",
  spam_risk_too_many_pending_share: "rate_limited",
  reached_active_user_cap: "rate_limited",
  rate_limit_exceeded: "rate_limited",
});
const ERROR_HINTS = Object.freeze({
  unaudited_client_can_only_post_to_private_accounts: "TikTok has not audited this app yet: it may post only SELF_ONLY, and only while the TikTok account is private. Make the account private, use the draft mode, or have the app audited (docs/owner-setup.md)",
  scope_not_authorized: "the connection lacks a scope (video.upload for drafts, video.publish for direct posts): connect tiktok again and allow it",
  spam_risk_too_many_posts: "TikTok's daily posting limit for this account is reached; try tomorrow",
  spam_risk_too_many_pending_share: "five drafts are already waiting in the TikTok inbox; post or delete them in the app first",
  reached_active_user_cap: "the app reached TikTok's daily limit of posting accounts",
  privacy_level_option_mismatch: "the account does not offer this privacy level",
});

/**
 * How TikTok splits a file into chunks.
 *
 * @param sizeBytes - File size (number)
 * @returns `{chunkSize, totalChunkCount}` (object)
 */
export function tiktokChunkPlan(sizeBytes) {
  if (sizeBytes <= SINGLE_CHUNK_MAX_BYTES) return { chunkSize: sizeBytes, totalChunkCount: 1 };
  return { chunkSize: CHUNK_BYTES, totalChunkCount: Math.floor(sizeBytes / CHUNK_BYTES) };
}

/**
 * Which TikTok flow a post takes.
 *
 * @param visibility - "private" or "public" (string)
 * @param privateMode - "draft" or "self_only" (string)
 * @returns `{flow: "inbox"|"direct", privacyLevel}` (object)
 */
export function tiktokFlow(visibility, privateMode = "draft") {
  if (visibility === "public") return { flow: "direct", privacyLevel: "PUBLIC_TO_EVERYONE" };
  return privateMode === "self_only" ? { flow: "direct", privacyLevel: "SELF_ONLY" } : { flow: "inbox", privacyLevel: null };
}

/**
 * The `post_info` of a direct post.
 *
 * @param post - Post (object)
 * @param privacyLevel - TikTok privacy level (string)
 * @param creator - creator_info data, for the interactions the account turned off (object, optional)
 * @returns post_info (object)
 */
export function buildTikTokPostInfo(post, privacyLevel, creator = {}) {
  const allowed = new Set(post.tiktokInteractions ?? []);
  return {
    title: buildPostText("tiktok", post).text,
    privacy_level: privacyLevel,
    disable_comment: !allowed.has("comment") || creator.comment_disabled === true,
    disable_duet: !allowed.has("duet") || creator.duet_disabled === true,
    disable_stitch: !allowed.has("stitch") || creator.stitch_disabled === true,
    is_aigc: post.aiGenerated === true,
  };
}

function sourceInfo(sizeBytes) {
  const { chunkSize, totalChunkCount } = tiktokChunkPlan(sizeBytes);
  return { source: "FILE_UPLOAD", video_size: sizeBytes, chunk_size: chunkSize, total_chunk_count: totalChunkCount };
}

/**
 * The requests a publish would send, for the dry run.
 *
 * @param post - Post (object)
 * @param video - `{fileName, sizeBytes}` (object)
 * @param options - `{privateMode}` (object)
 * @returns `{requests}` (object)
 */
export function planTikTok(post, video, { privateMode } = {}) {
  const { flow, privacyLevel } = tiktokFlow(post.visibility, privateMode);
  const { totalChunkCount } = tiktokChunkPlan(video.sizeBytes);
  const upload = { method: "PUT", url: "<upload_url from the init answer>", body: `<${video.fileName}, ${video.sizeBytes} bytes, ${totalChunkCount} chunk(s)>` };
  const status = { method: "POST", url: `${TIKTOK_API_URL}/post/publish/status/fetch/`, body: { publish_id: "<from the init answer>" } };
  if (flow === "inbox") return { requests: [{ method: "POST", url: `${TIKTOK_API_URL}/post/publish/inbox/video/init/`, body: { source_info: sourceInfo(video.sizeBytes) } }, upload, status] };
  return { requests: [
    { method: "POST", url: `${TIKTOK_API_URL}/post/publish/creator_info/query/`, body: null },
    { method: "POST", url: `${TIKTOK_API_URL}/post/publish/video/init/`, body: { post_info: buildTikTokPostInfo(post, privacyLevel), source_info: sourceInfo(video.sizeBytes) } },
    upload, status,
  ] };
}

/**
 * Posts one video.
 *
 * @param context - `{tokens, fetchImpl, sleep, fileSystem}` (object)
 * @param request - `{video, post, signal, privateMode}` (object)
 * @returns Outcome (Promise<object>)
 */
export async function publishTikTok(context, { video, post, signal, privateMode = "draft" }) {
  if (!(video.sizeBytes > 0)) throw new PluginError("The video file is empty", { kind: "invalid_input" });
  if (video.sizeBytes > MAX_VIDEO_BYTES) throw new PluginError("TikTok accepts videos up to 4 GB", { kind: "invalid_input" });
  const { flow, privacyLevel } = tiktokFlow(post.visibility, privateMode);
  let initPath = "/post/publish/inbox/video/init/";
  let initBody = { source_info: sourceInfo(video.sizeBytes) };
  if (flow === "direct") {
    const creator = await queryCreatorInfo(context, signal);
    assertPrivacyOffered(creator, privacyLevel);
    if (post.durationSeconds && creator.max_video_post_duration_sec && post.durationSeconds > creator.max_video_post_duration_sec) {
      throw new PluginError(`The video is ${post.durationSeconds} s; this TikTok account can post at most ${creator.max_video_post_duration_sec} s`, { kind: "invalid_input" });
    }
    initPath = "/post/publish/video/init/";
    initBody = { post_info: buildTikTokPostInfo(post, privacyLevel, creator), source_info: initBody.source_info };
  }
  const { answer } = await authorizedRequest(context, "tiktok", {
    service: SERVICE, signal,
    build: (accessToken) => jsonPost(`${TIKTOK_API_URL}${initPath}`, accessToken, initBody),
    toError: tiktokError,
  });
  const publishId = answer.json?.data?.publish_id;
  const uploadUrl = answer.json?.data?.upload_url;
  if (typeof publishId !== "string" || typeof uploadUrl !== "string") throw new PluginError("TikTok returned no publish_id or upload_url; nothing was posted", { kind: "api_error" });
  await uploadChunks(context, { uploadUrl: assertHttpsHost(uploadUrl, TIKTOK_UPLOAD_HOSTS, "TikTok upload URL").toString(), video, signal });
  const final = await waitForTikTok(context, { publishId, flow, signal });
  return describeTikTokOutcome({ flow, privacyLevel, publishId, final, visibility: post.visibility });
}

function jsonPost(url, accessToken, body) {
  return {
    url, method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=UTF-8", accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

async function queryCreatorInfo(context, signal) {
  const { answer } = await authorizedRequest(context, "tiktok", {
    service: SERVICE, signal, isRead: true,
    build: (accessToken) => jsonPost(`${TIKTOK_API_URL}/post/publish/creator_info/query/`, accessToken, undefined),
    toError: tiktokError,
  });
  return answer.json?.data ?? {};
}

function assertPrivacyOffered(creator, privacyLevel) {
  const options = Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
  if (options.includes(privacyLevel)) return;
  const offered = options.length ? options.join(", ") : "none";
  const hint = privacyLevel === "PUBLIC_TO_EVERYONE"
    ? "A public post needs a TikTok account that is public and an app TikTok has audited (an unaudited app may post SELF_ONLY only); post privately instead"
    : "The account does not offer it right now";
  throw new PluginError(`TikTok does not offer ${privacyLevel} for @${creator.creator_username ?? "this account"} (offered: ${offered}). ${hint}`, { kind: "permission_denied" });
}

async function uploadChunks(context, { uploadUrl, video, signal }) {
  const { chunkSize, totalChunkCount } = tiktokChunkPlan(video.sizeBytes);
  const handle = await context.fileSystem.open(video.path, "r");
  try {
    for (let index = 0; index < totalChunkCount; index += 1) {
      const start = index * chunkSize;
      const end = index === totalChunkCount - 1 ? video.sizeBytes : start + chunkSize;
      const bytes = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
      if (bytesRead !== bytes.length) throw new PluginError("The video file changed while it was uploaded; nothing was posted", { kind: "invalid_input" });
      await putChunk(context, { uploadUrl, bytes, range: `bytes ${start}-${end - 1}/${video.sizeBytes}`, isLast: index === totalChunkCount - 1, signal });
    }
  } finally {
    await handle.close();
  }
}

async function putChunk(context, { uploadUrl, bytes, range, isLast, signal }) {
  for (let attempt = 1; ; attempt += 1) {
    let answer;
    try {
      // The upload_url carries its own authorisation; no token is sent to it.
      answer = await sendHttp({ fetchImpl: context.fetchImpl, url: uploadUrl, method: "PUT", signal, service: SERVICE, timeoutMs: CHUNK_TIMEOUT_MS, headers: { "content-type": "video/mp4", "content-range": range }, body: bytes });
    } catch (sendError) {
      if (sendError.kind !== "network_error" || attempt >= CHUNK_ATTEMPTS) throw withNothingPosted(sendError);
      await context.sleep(2000 * attempt, signal);
      continue;
    }
    if (answer.status === 201 || (answer.status === 206 && !isLast) || (answer.ok && isLast)) return;
    if (answer.status >= 500 && attempt < CHUNK_ATTEMPTS) {
      await context.sleep(2000 * attempt, signal);
      continue;
    }
    const reason = answer.status === 403 ? "the upload URL expired (it is valid for one hour)" : answer.status === 416 ? "TikTok expected a different byte range" : `HTTP ${answer.status}`;
    throw new PluginError(`TikTok refused the video upload (${reason}); nothing was posted`, { kind: answer.status >= 500 ? "api_error" : "invalid_input", retryable: answer.status >= 500 || answer.status === 403 });
  }
}

function withNothingPosted(error) {
  return new PluginError(`${error.message}; the upload did not finish, so nothing was posted`, { kind: error.kind, retryable: error.retryable });
}

async function waitForTikTok(context, { publishId, flow, signal }) {
  const goal = flow === "inbox" ? "SEND_TO_USER_INBOX" : "PUBLISH_COMPLETE";
  let last = null;
  for (let poll = 0; poll < STATUS_POLLS; poll += 1) {
    await context.sleep(STATUS_POLL_MS, signal);
    const { answer } = await authorizedRequest(context, "tiktok", {
      service: SERVICE, signal, isRead: true,
      build: (accessToken) => jsonPost(`${TIKTOK_API_URL}/post/publish/status/fetch/`, accessToken, { publish_id: publishId }),
      toError: tiktokError,
    });
    last = answer.json?.data ?? {};
    if (last.status === goal || last.status === "PUBLISH_COMPLETE") return last;
    if (last.status === "FAILED") {
      const reason = String(last.fail_reason ?? "no reason given");
      throw new PluginError(`TikTok could not process the video: ${reason} (publish_id ${publishId})`, { kind: reason.startsWith("spam_risk") ? "rate_limited" : "api_error", retryable: reason === "internal" });
    }
  }
  return { ...last, still_processing: true };
}

function describeTikTokOutcome({ flow, privacyLevel, publishId, final, visibility }) {
  const postIds = Array.isArray(final?.publicaly_available_post_id) ? final.publicaly_available_post_id : [];
  const base = { platform: "tiktok", visibility, id: publishId, url: null, privacy_level: privacyLevel };
  const pending = final?.still_processing ? ` TikTok is still processing it (publish_id ${publishId}); check ${WHERE_TO_LOOK.tiktok} in a few minutes.` : "";
  if (flow === "inbox") return { ...base, status: "uploaded", note: `sent to your TikTok inbox as a draft (you finish and post it in the app).${pending}`.trim() };
  if (privacyLevel === "SELF_ONLY") return { ...base, status: "uploaded", note: `posted to TikTok as "only me" (SELF_ONLY): nobody else sees it until you change it in the app.${pending}`.trim() };
  return { ...base, status: "published", id: postIds[0] ? String(postIds[0]) : publishId, note: `posted publicly; see ${WHERE_TO_LOOK.tiktok}.${pending}`.trim() };
}

/**
 * Maps a TikTok answer to a PluginError, or null for a success (error.code "ok" or none on a 2xx).
 *
 * @param answer - From sendHttp (object)
 * @param secrets - Values to redact (string[])
 * @returns PluginError or null
 */
export function tiktokError(answer, secrets = []) {
  const error = answer.json?.error;
  const code = typeof error?.code === "string" ? error.code : null;
  if (answer.ok && (!code || code === "ok")) return null;
  const logId = error?.log_id ?? error?.logid;
  const hint = ERROR_HINTS[code];
  const detail = [code, hint ?? error?.message, logId ? `log_id ${logId}` : null].filter(Boolean).join(": ");
  const kind = ERROR_KINDS[code];
  return httpError({ service: SERVICE, status: answer.status, detail, secrets, ...(kind ? { kind, retryable: false } : {}) });
}

/**
 * Checks the TikTok connection: who is connected and, with video.publish, which privacy levels a direct post may use.
 *
 * @param context - `{tokens, fetchImpl, sleep}` (object)
 * @param signal - AbortSignal (optional)
 * @param options - `{privateMode}` (object)
 * @returns `{account, problems, notes, privacy_level_options}` (Promise<object>)
 */
export async function checkTikTok(context, signal, { privateMode = "draft" } = {}) {
  const problems = [];
  const notes = [];
  const { answer, record } = await authorizedRequest(context, "tiktok", {
    service: SERVICE, signal, isRead: true,
    build: (accessToken) => ({ url: `${TIKTOK_API_URL}/user/info/?fields=open_id,display_name`, headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } }),
    toError: tiktokError,
  });
  const user = answer.json?.data?.user ?? {};
  const scopes = String(record.scope ?? "").split(/[\s,]+/).filter(Boolean);
  if (scopes.length && !scopes.includes("video.upload")) problems.push("the connection lacks video.upload (drafts); connect tiktok again");
  let privacyOptions = [];
  if (scopes.length === 0 || scopes.includes("video.publish")) {
    try {
      const creator = await queryCreatorInfo(context, signal);
      privacyOptions = Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
      if (!privacyOptions.includes("PUBLIC_TO_EVERYONE")) notes.push("public posts are not possible now (the account is private, or the app is not audited yet: unaudited apps post SELF_ONLY only)");
    } catch (creatorError) {
      if (creatorError.kind === "auth_error") throw creatorError;
      (privateMode === "self_only" ? problems : notes).push(`creator_info failed: ${creatorError.message}`);
    }
  } else {
    (privateMode === "self_only" ? problems : notes).push("the connection lacks video.publish: drafts only (no direct or public posts)");
  }
  if (record.refresh_token_expires_at) notes.push(`the connection refresh token is valid until ${record.refresh_token_expires_at.slice(0, 10)}; connect tiktok again before then if it is not renewed`);
  return { account: { id: user.open_id ?? record.account?.id ?? null, name: user.display_name ?? record.account?.name ?? "" }, problems, notes, privacy_level_options: privacyOptions };
}
