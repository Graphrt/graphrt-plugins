/**
 * Publishing through Composio (https://docs.composio.dev, API v3.1): the video is uploaded once per platform to
 * Composio's file storage (an upload request, then a PUT of the bytes to the presigned URL it returns), then the
 * platform's tool is executed with the file reference:
 *
 *   youtube    YOUTUBE_UPLOAD_VIDEO           privacyStatus private (default) or public
 *   tiktok     TIKTOK_UPLOAD_VIDEO            publish=false: a draft in the TikTok inbox (default); public posts
 *   instagram  INSTAGRAM_POST_IG_USER_MEDIA   then INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH; public only
 *
 * The Composio key is sent only to backend.composio.dev, never to the storage host. Tool executions are not
 * retried: a failure after the request left may still have posted, so the error says where to look.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createApiClient } from "../shared/api-client.mjs";
import { PluginError } from "../shared/graphrt-plugin.mjs";
import { pathSegment } from "../shared/path.mjs";
import { buildPostText, PRIVATE_MEANS } from "./platforms.mjs";

export const COMPOSIO_BASE_URL = "https://backend.composio.dev";
const API_PREFIX = "/api/v3.1";
const EXECUTE_TIMEOUT_MS = 280000;
const UPLOAD_TIMEOUT_MS = 300000;
/** Hosts Composio's presigned upload URLs point at (S3, Azure Blob, R2, GCS); anything else is refused. */
export const STORAGE_HOST_SUFFIXES = Object.freeze([".amazonaws.com", ".blob.core.windows.net", ".r2.cloudflarestorage.com", ".storage.googleapis.com", ".composio.dev"]);

/** Tool slugs and the arguments the plugin sends, per platform. check() compares them with the live schemas. */
export const PLATFORM_TOOLS = Object.freeze({
  youtube: { toolkit: "youtube", upload: "YOUTUBE_UPLOAD_VIDEO", expectedArguments: ["title", "description", "categoryId", "tags", "privacyStatus", "videoFilePath"], where: "YouTube Studio > Content" },
  tiktok: { toolkit: "tiktok", upload: "TIKTOK_UPLOAD_VIDEO", expectedArguments: ["file_to_upload", "caption", "publish", "privacy_level"], where: "the TikTok app: inbox and profile" },
  instagram: {
    toolkit: "instagram", upload: "INSTAGRAM_POST_IG_USER_MEDIA", publishTool: "INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH",
    expectedArguments: ["ig_user_id", "media_type", "video_file", "caption"], where: "the Instagram app: your profile's Reels",
  },
});

/**
 * Creates the Composio publisher.
 *
 * @param options - `{apiKey, settings, fetchImpl}`: the key, plugin settings (user id, connected accounts,
 *   Instagram user id) and a fetch override for tests (object)
 * @returns `{name, publish, check}` (object)
 */
export function createComposioPublisher({ apiKey, settings, fetchImpl }) {
  const api = createApiClient({
    baseUrl: COMPOSIO_BASE_URL,
    fetchImpl,
    authorize: ({ headers }) => {
      headers["x-api-key"] = apiKey;
      return [apiKey];
    },
    parseError: (status, body) => {
      const message = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
      // Composio echoes a masked key ("Invalid API key: abc**wxyz"); even masked, it is not shown.
      const safeMessage = typeof message === "string" ? message.replace(/(api[ _-]?key\s*[:=]?\s*)\S+/gi, "$1[redacted]").slice(0, 400) : "";
      return { message: safeMessage ? `Composio ${status}: ${safeMessage}` : `Composio answered ${status}` };
    },
  });
  const context = { api, settings, fetchImpl: fetchImpl ?? ((...fetchArguments) => globalThis.fetch(...fetchArguments)), secrets: [apiKey] };
  return {
    name: "composio",
    publish: (request) => publishOne(context, request),
    check: (request) => checkPlatforms(context, request),
  };
}

/**
 * The tool calls that post one video, in order. The dry run shows these; publish runs them.
 *
 * @param platform - youtube, tiktok or instagram (string)
 * @param post - `{title, caption, hashtags, visibility, youtubeCategoryId}` (object)
 * @param settings - Plugin settings (object)
 * @param fileReference - The uploaded file's reference, or a placeholder in a dry run (object)
 * @returns `{skipped: note}` when the platform cannot do this visibility, else `{calls: [{tool, arguments}]}`; an
 *   argument value "{previous_id}" stands for the id the call before returns (object)
 */
export function planToolCalls(platform, post, settings, fileReference) {
  const tools = PLATFORM_TOOLS[platform];
  const text = buildPostText(platform, post);
  const isPublic = post.visibility === "public";
  if (platform === "youtube") {
    return { calls: [{ tool: tools.upload, arguments: {
      title: text.title, description: text.text, categoryId: post.youtubeCategoryId, tags: post.hashtags.map((tag) => tag.replace(/^#/, "")),
      privacyStatus: isPublic ? "public" : "private", videoFilePath: fileReference,
    } }] };
  }
  if (platform === "tiktok") {
    return { calls: [{ tool: tools.upload, arguments: {
      file_to_upload: fileReference, caption: text.text, publish: isPublic, privacy_level: isPublic ? "PUBLIC_TO_EVERYONE" : "SELF_ONLY", is_aigc: true,
    } }] };
  }
  if (!isPublic) return { skipped: PRIVATE_MEANS.instagram };
  const igUserId = settings.instagramUserId ?? "{SHORT_VIDEO_INSTAGRAM_USER_ID}";
  return { calls: [
    { tool: tools.upload, arguments: { ig_user_id: igUserId, media_type: "REELS", video_file: fileReference, caption: text.text, share_to_feed: true } },
    { tool: tools.publishTool, arguments: { ig_user_id: igUserId, creation_id: "{previous_id}" } },
  ] };
}

async function publishOne(context, { platform, video, post, signal }) {
  const tools = PLATFORM_TOOLS[platform];
  const visibility = post.visibility;
  const preview = planToolCalls(platform, post, context.settings, null);
  if (preview.skipped) return { platform, status: "skipped", visibility, id: null, url: null, note: preview.skipped };
  if (platform === "instagram" && !context.settings.instagramUserId) {
    throw new PluginError("Set SHORT_VIDEO_INSTAGRAM_USER_ID to your Instagram professional account id before posting Reels", { kind: "setup_required" });
  }
  const fileReference = await uploadVideo(context, { toolkit: tools.toolkit, tool: tools.upload, video, signal });
  const { calls } = planToolCalls(platform, post, context.settings, fileReference);
  let previousId = null;
  for (const call of calls) {
    const callArguments = Object.fromEntries(Object.entries(call.arguments).map(([name, value]) => [name, value === "{previous_id}" ? previousId : value]));
    const data = await executeTool(context, platform, call.tool, callArguments, signal);
    previousId = findId(data, ["id", "videoId", "video_id", "publish_id", "creation_id", "media_id"]);
    if (!previousId && call !== calls[calls.length - 1]) {
      throw new PluginError(`${call.tool} returned no id; nothing was posted publicly`, { kind: "api_error", retryable: false });
    }
  }
  const isPublic = visibility === "public";
  const url = platform === "youtube" && previousId ? `https://youtube.com/shorts/${encodeURIComponent(previousId)}` : null;
  return { platform, status: isPublic ? "published" : "uploaded", visibility, id: previousId, url, note: isPublic ? `posted publicly; see ${tools.where}` : PRIVATE_MEANS[platform] };
}

async function uploadVideo(context, { toolkit, tool, video, signal }) {
  const bytes = await readFile(video.path);
  const md5 = createHash("md5").update(bytes).digest("hex");
  const ticket = await context.api.request({
    method: "POST", path: `${API_PREFIX}/files/upload/request`, signal, idempotent: true,
    json: { toolkit_slug: toolkit, tool_slug: tool, filename: video.fileName, mimetype: "video/mp4", md5 },
  });
  const uploadUrl = ticket?.new_presigned_url ?? ticket?.newPresignedUrl;
  const key = ticket?.key;
  if (typeof uploadUrl !== "string" || typeof key !== "string" || !key) throw new PluginError("Composio did not return an upload URL for the video", { kind: "api_error" });
  assertStorageUrl(uploadUrl);
  const headers = { "content-type": "video/mp4" };
  if (ticket?.metadata?.storage_backend === "azure_blob_storage" || new URL(uploadUrl).hostname.endsWith(".blob.core.windows.net")) headers["x-ms-blob-type"] = "BlockBlob";
  const timeoutSignal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  let response;
  try {
    response = await context.fetchImpl(uploadUrl, { method: "PUT", headers, body: bytes, redirect: "error", signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal });
  } catch (uploadError) {
    if (signal?.aborted) throw new PluginError("The upload was cancelled; nothing was posted", { kind: "cancelled" });
    throw new PluginError(`The video upload to Composio's storage failed (${uploadError?.name ?? "network error"}); nothing was posted`, { kind: "network_error", retryable: true });
  }
  if (!response.ok) throw new PluginError(`Composio's storage refused the video upload (HTTP ${response.status}); nothing was posted`, { kind: "api_error", retryable: response.status >= 500 });
  return { name: video.fileName, mimetype: "video/mp4", s3key: key };
}

/**
 * Refuses an upload URL that is not https on a known storage host.
 *
 * @param uploadUrl - The presigned URL (string)
 * @throws PluginError kind `api_error` - When it is not
 */
export function assertStorageUrl(uploadUrl) {
  let parsed;
  try {
    parsed = new URL(uploadUrl);
  } catch {
    throw new PluginError("Composio returned an upload URL that is not a URL", { kind: "api_error" });
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !STORAGE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new PluginError(`Refusing to upload the video to ${parsed.protocol}//${host}: not a known storage host`, { kind: "api_error" });
  }
}

async function executeTool(context, platform, toolSlug, toolArguments, signal) {
  const accountId = context.settings.composio.connectedAccounts[platform];
  let body;
  try {
    body = await context.api.request({
      method: "POST", path: `${API_PREFIX}/tools/execute/${pathSegment(toolSlug)}`, signal, timeoutMs: EXECUTE_TIMEOUT_MS,
      json: { user_id: context.settings.composio.userId, ...(accountId ? { connected_account_id: accountId } : {}), arguments: toolArguments },
    });
  } catch (executeError) {
    if (!(executeError instanceof PluginError) || ["auth_error", "invalid_input", "cancelled", "permission_denied", "not_found"].includes(executeError.kind)) throw executeError;
    throw new PluginError(`${toolSlug} did not answer cleanly (${executeError.message}); it may still have posted, check ${PLATFORM_TOOLS[platform].where} before trying again`, { kind: executeError.kind, retryable: false });
  }
  if (body?.successful !== true) {
    const reason = typeof body?.error === "string" ? body.error : body?.error?.message ?? "no reason given";
    throw new PluginError(`${toolSlug} failed: ${String(reason).slice(0, 400)}${body?.log_id ? ` (Composio log ${body.log_id})` : ""}`, { kind: "api_error", retryable: false });
  }
  return body.data ?? {};
}

// Composio wraps provider responses differently per tool; look for the id a few levels down.
function findId(data, keys, depth = 0) {
  if (!data || typeof data !== "object" || depth > 3) return null;
  for (const key of keys) if (typeof data[key] === "string" && data[key]) return data[key];
  for (const value of Object.values(data)) {
    const found = findId(value, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

async function checkPlatforms(context, { platforms, signal }) {
  const report = [];
  for (const platform of platforms) {
    const tools = PLATFORM_TOOLS[platform];
    const problems = [];
    let accounts = [];
    try {
      const listing = await context.api.request({
        path: `${API_PREFIX}/connected_accounts`, signal,
        query: { toolkit_slugs: tools.toolkit, user_ids: context.settings.composio.userId, statuses: "ACTIVE", limit: 20 },
      });
      accounts = (Array.isArray(listing?.items) ? listing.items : []).map((item) => ({ id: String(item?.id ?? ""), status: String(item?.status ?? "") }));
    } catch (listError) {
      if (listError.kind === "auth_error") throw listError;
      problems.push(`could not list connected accounts: ${listError.message}`);
    }
    const configured = context.settings.composio.connectedAccounts[platform];
    if (accounts.length === 0 && problems.length === 0) problems.push(`no active ${tools.toolkit} account is connected for Composio user "${context.settings.composio.userId}"`);
    if (configured && accounts.length > 0 && !accounts.some((account) => account.id === configured)) problems.push(`the configured account ${configured} is not among the active ones`);
    if (!configured && accounts.length > 1) problems.push(`${accounts.length} accounts are connected; set COMPOSIO_ACCOUNT_IDS (e.g. ${platform}=<id>) to choose one`);
    if (platform === "instagram" && !context.settings.instagramUserId) problems.push("SHORT_VIDEO_INSTAGRAM_USER_ID is not set");
    const missingArguments = [];
    for (const slug of [tools.upload, ...(tools.publishTool ? [tools.publishTool] : [])]) {
      try {
        const schema = await context.api.request({ path: `${API_PREFIX}/tools/${pathSegment(slug)}`, signal });
        const known = Object.keys(schema?.input_parameters?.properties ?? {});
        if (slug === tools.upload) missingArguments.push(...tools.expectedArguments.filter((name) => !known.includes(name)));
      } catch (schemaError) {
        if (schemaError.kind === "auth_error") throw schemaError;
        problems.push(`tool ${slug}: ${schemaError.message}`);
      }
    }
    if (missingArguments.length > 0) problems.push(`${tools.upload} no longer takes ${missingArguments.join(", ")}; the plugin needs an update`);
    report.push({ platform, ready: problems.length === 0, accounts: accounts.map((account) => account.id), problems, private_means: PRIVATE_MEANS[platform] });
  }
  return report;
}
