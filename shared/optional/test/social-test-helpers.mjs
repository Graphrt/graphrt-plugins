/**
 * Test helpers for the direct social publishers: a routing fake fetch (with response headers), a temp token
 * folder with saved connections, a Google client file, and a sleep that only records.
 */
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTokenStore } from "../lib/social-token-store.mjs";

export const NOW = Date.parse("2026-11-30T10:00:00Z");
export const HOUR_LATER = new Date(NOW + 3600000).toISOString();
export const HOUR_AGO = new Date(NOW - 3600000).toISOString();
export const VIDEO_BYTES = Buffer.from("pretend this is an mp4 video file");
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A fake fetch that answers by route and records each call.
 *
 * @param routes - `[{match: (call) => boolean, reply: (call) => {status, json, text, headers} | Error}]`; the first
 *   match answers; `once: true` routes answer one call only (Array<object>)
 * @returns fetch with `calls` `{url, method, headers, body, json, form}` (function)
 */
export function createFakeFetch(routes) {
  const calls = [];
  const remaining = routes.map((route) => ({ ...route, used: false }));
  const fetchImpl = async (url, init = {}) => {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    const call = { url: String(url), method: init.method ?? "GET", headers, body: init.body };
    if (typeof init.body === "string") {
      try {
        call.json = JSON.parse(init.body);
      } catch {
        call.json = undefined;
      }
      if (headers["content-type"] === "application/x-www-form-urlencoded") call.form = Object.fromEntries(new URLSearchParams(init.body));
    }
    calls.push(call);
    const route = remaining.find((candidate) => !(candidate.once && candidate.used) && candidate.match(call));
    if (!route) return new Response(JSON.stringify({ error: { message: `no route for ${call.method} ${call.url}` } }), { status: 599 });
    route.used = true;
    const reply = route.reply(call);
    if (reply instanceof Error) throw reply;
    // Like Node's fetch: `redirect: "error"` refuses every 3xx answer, even YouTube's 308 without a Location.
    if (init.redirect === "error" && REDIRECT_STATUSES.has(reply.status)) throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    const body = reply.text ?? (reply.json === undefined ? null : JSON.stringify(reply.json));
    return new Response(reply.status === 204 ? null : body, { status: reply.status ?? 200, headers: { "content-type": "application/json", ...reply.headers } });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/**
 * A sleep that resolves at once and records the waits.
 *
 * @returns sleep function with `waits` (function)
 */
export function createInstantSleep() {
  const waits = [];
  const sleep = async (milliseconds) => {
    waits.push(milliseconds);
  };
  sleep.waits = waits;
  return sleep;
}

/**
 * Runs work with a temp folder holding a token folder, a Google client file, a TikTok secret file and a video.
 *
 * @param work - `async ({folder, tokenDirectory, environment, store, videoPath, video}) => result` (function)
 * @returns work's result (Promise)
 */
export async function withSocialFolder(work) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "social-publisher-test-")));
  try {
    const tokenDirectory = join(folder, "tokens");
    const clientFile = join(folder, "google-client.json");
    await writeFile(clientFile, JSON.stringify({ installed: { client_id: "test-client.apps.example", client_secret: "test-google-secret", redirect_uris: ["http://localhost"] } }));
    const tiktokSecretFile = join(folder, "tiktok-secret.txt");
    await writeFile(tiktokSecretFile, "test-tiktok-secret\n");
    const videoPath = join(folder, "clip.mp4");
    await writeFile(videoPath, VIDEO_BYTES);
    const environment = {
      HOME: folder,
      SOCIAL_PUBLISHER_TOKEN_DIR: tokenDirectory,
      SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE: clientFile,
      SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY: "test-tiktok-key",
      SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET_PATH: tiktokSecretFile,
    };
    const store = createTokenStore({ directory: tokenDirectory, now: () => NOW });
    return await work({ folder, tokenDirectory, environment, store, videoPath, video: { path: videoPath, fileName: "clip.mp4", sizeBytes: VIDEO_BYTES.length } });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Saved connections as the connect command writes them. */
export const RECORDS = Object.freeze({
  youtube: { client_id: "test-client.apps.example", access_token: "yt-access-1", access_token_expires_at: HOUR_LATER, refresh_token: "yt-refresh-1", refresh_token_expires_at: null, scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly", account: { id: "UC1", name: "My Channel" } },
  tiktok: { client_id: "test-tiktok-key", access_token: "tt-access-1", access_token_expires_at: HOUR_LATER, refresh_token: "tt-refresh-1", refresh_token_expires_at: "2027-05-30T10:00:00.000Z", scope: "user.info.basic,video.upload,video.publish", account: { id: "open-1", name: "Creator" } },
  instagram: { client_id: "1234", access_token: "ig-user-token", access_token_expires_at: "2027-01-29T10:00:00.000Z", refresh_token: null, refresh_token_expires_at: null, scope: null, page_id: "555", page_access_token: "ig-page-token", ig_user_id: "17841400000000001", account: { id: "17841400000000001", name: "mybrand" } },
});

/**
 * Saves connections.
 *
 * @param store - Token store (object)
 * @param overrides - `{youtube: {...}, ...}`; a platform with `false` is left unconnected (object)
 * @returns Promise
 */
export async function saveConnections(store, overrides = {}) {
  for (const platform of ["youtube", "tiktok", "instagram"]) {
    if (overrides[platform] === false) continue;
    await store.write(platform, { ...RECORDS[platform], ...overrides[platform], connected_at: new Date(NOW).toISOString() });
  }
}

/** A post as the operations build it. */
export function samplePost(overrides = {}) {
  return { title: "Why onions sting", caption: "Short answer.", hashtags: ["#onion", "#science"], visibility: "private", youtubeCategoryId: "27", aiGenerated: true, tiktokInteractions: [], ...overrides };
}
