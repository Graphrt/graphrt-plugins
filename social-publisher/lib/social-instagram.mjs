/**
 * Instagram Reels through the Instagram Graph API with Facebook Login (graph.facebook.com, checked against the docs,
 * 2026-11), using the resumable upload so no public video URL is needed:
 *
 *   1. GET  /{ig-user-id}/content_publishing_limit   refuse early when the 24-hour publishing quota is used up
 *   2. POST /{ig-user-id}/media  media_type=REELS, upload_type=resumable, caption, share_to_feed -> {id, uri}
 *   3. POST {uri} (rupload.facebook.com/ig-api-upload/...) with `Authorization: OAuth <token>`, `offset: 0`,
 *      `file_size: <bytes>` and the video as the body
 *   4. GET  /{container-id}?fields=status_code,status until FINISHED (ERROR and EXPIRED fail)
 *   5. POST /{ig-user-id}/media_publish  creation_id -> the media id, then its permalink
 *
 * Instagram has no private or draft Reels through the API: a private post is skipped and says so. Step 5 is never
 * repeated after an unclear failure, because it may have posted. Reels may be up to 300 MB and 15 minutes.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { authorizedRequest } from "./social-credentials.mjs";
import { assertHttpsHost, httpError, sendHttp } from "./social-http.mjs";
import { DEFAULT_GRAPH_VERSION } from "./social-oauth.mjs";
import { buildPostText, PRIVATE_MEANS, WHERE_TO_LOOK } from "./social-post.mjs";

export const MAX_REEL_BYTES = 300 * 1024 * 1024;
export const RUPLOAD_HOSTS = Object.freeze(["rupload.facebook.com"]);
const SERVICE = "Instagram";
const UPLOAD_TIMEOUT_MS = 600000;
const STATUS_POLL_MS = 15000;
const STATUS_POLLS = 20;
const NUMERIC_ID = /^\d{1,40}$/;

/**
 * The Graph API root for a version.
 *
 * @param graphVersion - e.g. "v27.0" (string)
 * @returns URL (string)
 */
export function graphBaseUrl(graphVersion = DEFAULT_GRAPH_VERSION) {
  return `https://graph.facebook.com/${graphVersion}`;
}

/**
 * The container fields of a Reel.
 *
 * @param post - Post (object)
 * @returns Form fields (object)
 */
export function buildReelContainer(post) {
  return { media_type: "REELS", upload_type: "resumable", caption: buildPostText("instagram", post).text, share_to_feed: "true" };
}

/**
 * The requests a publish would send, for the dry run.
 *
 * @param post - Post (object)
 * @param video - `{fileName, sizeBytes}` (object)
 * @param options - `{graphVersion, igUserId}` (object)
 * @returns `{skipped}` for a private post, else `{requests}` (object)
 */
export function planInstagram(post, video, { graphVersion, igUserId } = {}) {
  if (post.visibility !== "public") return { skipped: PRIVATE_MEANS.instagram };
  const base = graphBaseUrl(graphVersion);
  const user = igUserId ?? "<ig-user-id from the connection>";
  return { requests: [
    { method: "GET", url: `${base}/${user}/content_publishing_limit?fields=quota_usage,config`, body: null },
    { method: "POST", url: `${base}/${user}/media`, body: buildReelContainer(post) },
    { method: "POST", url: "<uri from the container answer, on rupload.facebook.com>", body: `<${video.fileName}, ${video.sizeBytes} bytes>` },
    { method: "GET", url: `${base}/<container-id>?fields=status_code,status`, body: null },
    { method: "POST", url: `${base}/${user}/media_publish`, body: { creation_id: "<container-id>" } },
  ] };
}

/**
 * Posts one Reel (public only; a private post is skipped).
 *
 * @param context - `{tokens, fetchImpl, sleep, fileSystem}` (object)
 * @param request - `{video, post, signal, graphVersion}` (object)
 * @returns Outcome (Promise<object>)
 */
export async function publishInstagram(context, { video, post, signal, graphVersion = DEFAULT_GRAPH_VERSION }) {
  if (post.visibility !== "public") return { platform: "instagram", status: "skipped", visibility: post.visibility, id: null, url: null, note: PRIVATE_MEANS.instagram };
  if (!(video.sizeBytes > 0)) throw new PluginError("The video file is empty", { kind: "invalid_input" });
  if (video.sizeBytes > MAX_REEL_BYTES) throw new PluginError("Instagram Reels may be at most 300 MB", { kind: "invalid_input" });
  const base = graphBaseUrl(graphVersion);
  const { record } = await context.tokens.get("instagram", { signal });
  const igUserId = readIgUserId(record);
  await assertQuotaLeft(context, base, igUserId, signal);
  const container = await authorizedRequest(context, "instagram", {
    service: SERVICE, signal,
    build: (accessToken) => formPost(`${base}/${igUserId}/media`, accessToken, buildReelContainer(post)),
    toError: graphError,
  });
  const containerId = String(container.answer.json?.id ?? "");
  const uploadUri = container.answer.json?.uri;
  if (!NUMERIC_ID.test(containerId) || typeof uploadUri !== "string") throw new PluginError("Instagram returned no container id or upload URI; nothing was posted", { kind: "api_error" });
  const bytes = await context.fileSystem.readFile(video.path);
  if (bytes.length !== video.sizeBytes) throw new PluginError("The video file changed while it was uploaded; nothing was posted", { kind: "invalid_input" });
  await uploadReel(context, { uploadUri: assertHttpsHost(uploadUri, RUPLOAD_HOSTS, "Instagram upload URI").toString(), bytes, accessToken: container.accessToken, secrets: context.tokens.secretsOf(container.record), signal });
  await waitUntilFinished(context, base, containerId, signal);
  const mediaId = await publishContainer(context, base, igUserId, containerId, signal);
  const permalink = await readPermalink(context, base, mediaId, signal);
  return { platform: "instagram", status: "published", visibility: "public", id: mediaId, url: permalink, note: `posted publicly; see ${WHERE_TO_LOOK.instagram}` };
}

function readIgUserId(record) {
  const igUserId = String(record.ig_user_id ?? "");
  if (!NUMERIC_ID.test(igUserId)) throw new PluginError("The Instagram connection has no Instagram account id; run the connect command for instagram again", { kind: "setup_required" });
  return igUserId;
}

function formPost(url, accessToken, fields) {
  return {
    url, method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  };
}

function graphGet(url, accessToken) {
  return { url, headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } };
}

async function readQuota(context, base, igUserId, signal) {
  const { answer } = await authorizedRequest(context, "instagram", {
    service: SERVICE, signal, isRead: true,
    build: (accessToken) => graphGet(`${base}/${igUserId}/content_publishing_limit?fields=quota_usage,config`, accessToken),
    toError: graphError,
  });
  const entry = answer.json?.data?.[0] ?? {};
  return { used: Number(entry.quota_usage ?? 0), total: Number(entry.config?.quota_total ?? 0) };
}

async function assertQuotaLeft(context, base, igUserId, signal) {
  const quota = await readQuota(context, base, igUserId, signal);
  if (quota.total > 0 && quota.used >= quota.total) {
    throw new PluginError(`Instagram's publishing limit is used up (${quota.used} of ${quota.total} posts in 24 hours); try later`, { kind: "rate_limited" });
  }
}

async function uploadReel(context, { uploadUri, bytes, accessToken, secrets, signal }) {
  for (let attempt = 1; ; attempt += 1) {
    let answer;
    try {
      answer = await sendHttp({
        fetchImpl: context.fetchImpl, url: uploadUri, method: "POST", signal, secrets, service: SERVICE, timeoutMs: UPLOAD_TIMEOUT_MS,
        headers: { authorization: `OAuth ${accessToken}`, offset: "0", file_size: String(bytes.length), accept: "application/json" }, body: bytes,
      });
    } catch (sendError) {
      if (sendError.kind === "network_error" && attempt < 2) {
        await context.sleep(3000, signal);
        continue;
      }
      throw new PluginError(`${sendError.message}; the Reel was not posted`, { kind: sendError.kind, retryable: sendError.retryable });
    }
    if (answer.ok && answer.json?.success !== false) return;
    if (answer.status >= 500 && attempt < 2) {
      await context.sleep(3000, signal);
      continue;
    }
    const failure = graphError(answer, secrets) ?? httpError({ service: SERVICE, status: answer.status, detail: answer.json?.message ?? "the upload was not accepted", secrets });
    throw new PluginError(`${failure.message}; the Reel was not posted`, { kind: failure.kind, retryable: failure.retryable });
  }
}

async function waitUntilFinished(context, base, containerId, signal) {
  for (let poll = 0; poll < STATUS_POLLS; poll += 1) {
    await context.sleep(STATUS_POLL_MS, signal);
    const { answer } = await authorizedRequest(context, "instagram", {
      service: SERVICE, signal, isRead: true,
      build: (accessToken) => graphGet(`${base}/${containerId}?fields=status_code,status`, accessToken),
      toError: graphError,
    });
    const statusCode = answer.json?.status_code;
    if (statusCode === "FINISHED") return;
    if (statusCode === "PUBLISHED") throw new PluginError(`The Instagram container ${containerId} is already published; see ${WHERE_TO_LOOK.instagram}`, { kind: "api_error" });
    if (statusCode === "ERROR" || statusCode === "EXPIRED") {
      throw new PluginError(`Instagram could not process the Reel (${statusCode}${answer.json?.status ? `: ${answer.json.status}` : ""}); nothing was posted`, { kind: "api_error" });
    }
  }
  throw new PluginError(`Instagram is still processing the Reel after ${(STATUS_POLLS * STATUS_POLL_MS) / 60000} minutes; nothing was posted. Try again later`, { kind: "timeout", retryable: true });
}

async function publishContainer(context, base, igUserId, containerId, signal) {
  let result;
  try {
    result = await authorizedRequest(context, "instagram", {
      service: SERVICE, signal,
      build: (accessToken) => formPost(`${base}/${igUserId}/media_publish`, accessToken, { creation_id: containerId }),
      toError: graphError,
    });
  } catch (publishError) {
    if (["auth_error", "permission_denied", "invalid_input", "cancelled", "rate_limited"].includes(publishError.kind)) throw publishError;
    throw new PluginError(`media_publish did not answer cleanly (${publishError.message}); it may still have posted, check ${WHERE_TO_LOOK.instagram} before trying again`, { kind: publishError.kind, retryable: false });
  }
  const mediaId = String(result.answer.json?.id ?? "");
  if (!mediaId) throw new PluginError(`media_publish returned no id; check ${WHERE_TO_LOOK.instagram}`, { kind: "api_error" });
  return mediaId;
}

async function readPermalink(context, base, mediaId, signal) {
  if (!NUMERIC_ID.test(mediaId)) return null;
  try {
    const { answer } = await authorizedRequest(context, "instagram", {
      service: SERVICE, signal, isRead: true,
      build: (accessToken) => graphGet(`${base}/${mediaId}?fields=permalink`, accessToken),
      toError: graphError,
    });
    return typeof answer.json?.permalink === "string" ? answer.json.permalink : null;
  } catch {
    return null; // the Reel is posted; only its link is missing
  }
}

/**
 * Maps a Graph API answer to a PluginError, or null for a success.
 *
 * @param answer - From sendHttp (object)
 * @param secrets - Values to redact (string[])
 * @returns PluginError or null
 */
export function graphError(answer, secrets = []) {
  const error = answer.json?.error;
  if (answer.ok && !error) return null;
  const code = Number(error?.code);
  const detail = [error?.message, error?.error_subcode ? `subcode ${error.error_subcode}` : null, error?.fbtrace_id ? `fbtrace_id ${error.fbtrace_id}` : null].filter(Boolean).join(", ");
  let kind;
  if (code === 190 || code === 102) kind = "auth_error";
  else if ([4, 17, 32, 613].includes(code)) kind = "rate_limited";
  else if (code === 10 || (code >= 200 && code <= 299)) kind = "permission_denied";
  else if (code === 100) kind = "invalid_input";
  return httpError({ service: SERVICE, status: answer.status, detail, secrets, ...(kind ? { kind } : {}) });
}

/**
 * Checks the Instagram connection: the account answers, and how much of the publishing quota is left.
 *
 * @param context - `{tokens, fetchImpl, sleep, now}` (object)
 * @param signal - AbortSignal (optional)
 * @param options - `{graphVersion}` (object)
 * @returns `{account, problems, notes}` (Promise<object>)
 */
export async function checkInstagram(context, signal, { graphVersion = DEFAULT_GRAPH_VERSION } = {}) {
  const problems = [];
  const notes = [PRIVATE_MEANS.instagram];
  const base = graphBaseUrl(graphVersion);
  const { record } = await context.tokens.get("instagram", { signal });
  const igUserId = readIgUserId(record);
  const { answer } = await authorizedRequest(context, "instagram", {
    service: SERVICE, signal, isRead: true,
    build: (accessToken) => graphGet(`${base}/${igUserId}?fields=id,username`, accessToken),
    toError: graphError,
  });
  try {
    const quota = await readQuota(context, base, igUserId, signal);
    if (quota.total > 0) notes.push(`${quota.used} of ${quota.total} API posts used in the last 24 hours`);
    if (quota.total > 0 && quota.used >= quota.total) problems.push("the 24-hour publishing limit is used up");
  } catch (quotaError) {
    if (quotaError.kind === "auth_error") throw quotaError;
    problems.push(`content_publishing_limit failed: ${quotaError.message}`);
  }
  if (!record.page_access_token && record.access_token_expires_at) {
    const daysLeft = Math.floor((Date.parse(record.access_token_expires_at) - (context.now?.() ?? Date.now())) / 86400000);
    if (daysLeft < 7) problems.push(`the Instagram connection expires in ${Math.max(daysLeft, 0)} days; run the connect command for instagram again`);
  }
  return { account: { id: igUserId, name: answer.json?.username ?? record.account?.name ?? "" }, problems, notes };
}
