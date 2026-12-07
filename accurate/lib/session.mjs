/**
 * ACCURATE Online needs two more things than a bearer token (https://accurate.id/api-integration/api-example/):
 * the database is opened once with `GET https://account.accurate.id/api/open-db.do?id=<database id>`, which returns a
 * `session` (sent as `X-Session-ID`) and the `host` that serves that database. This module keeps the session in memory
 * per (token, database), opens it on first use, and refuses a call whose host differs from the configured one with a
 * message that names the right host.
 */
import { createHash } from "node:crypto";
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const ACCOUNT_HOST = "https://account.accurate.id";
const SESSION_TTL_MS = 10 * 60 * 1000;
const OPEN_TIMEOUT_MS = 30000;
const cachedSessions = new Map();
const pendingOpens = new Map();

/** Empties the session cache (for tests). */
export function clearSessionCache() {
  cachedSessions.clear();
  pendingOpens.clear();
}

/** `https://<server>.accurate.id` only: the token and session may only go to ACCURATE hosts. */
export function normalizeHost(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  const isAccurateHost = url.protocol === "https:" && /^([a-z0-9-]+\.)+accurate\.id$/.test(url.hostname) && !url.username && !url.password && url.port === "";
  return isAccurateHost ? url.origin : null;
}

function hashOf(parts) {
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/**
 * Returns the session of the database, opening it when needed.
 *
 * @param settings - `{token, databaseId, fetchImpl}` (object)
 * @returns `{session, host}` (Promise<object>)
 * @throws PluginError kind `auth_error` (token or database refused), `network_error` (retryable) or `api_error`
 */
export async function getSession({ token, databaseId, fetchImpl }) {
  const key = hashOf([token, databaseId]);
  const cached = cachedSessions.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (!pendingOpens.has(key)) {
    pendingOpens.set(key, openDatabase({ token, databaseId, fetchImpl }).then((value) => {
      cachedSessions.set(key, { value, expiresAt: Date.now() + SESSION_TTL_MS });
      return value;
    }).finally(() => pendingOpens.delete(key)));
  }
  return pendingOpens.get(key);
}

async function openDatabase({ token, databaseId, fetchImpl }) {
  let response;
  let body;
  try {
    response = await fetchImpl(`${ACCOUNT_HOST}/api/open-db.do?id=${encodeURIComponent(databaseId)}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(OPEN_TIMEOUT_MS) });
    body = await response.json().catch(() => ({}));
  } catch (transportError) {
    throw new PluginError(`Could not open the ACCURATE database: ${transportError?.cause?.message ?? transportError?.message}`, { kind: "network_error", retryable: true });
  }
  if (!response.ok || body?.s !== true || typeof body.session !== "string") {
    const reason = Array.isArray(body?.d) ? body.d.join("; ") : body?.d ?? body?.error_description ?? `HTTP ${response.status}`;
    const kind = response.status >= 500 ? "api_error" : response.status === 401 || response.status === 403 ? "auth_error" : "invalid_input";
    throw new PluginError(`ACCURATE refused to open database ${databaseId}: ${String(reason).replaceAll(token, "[redacted]")}. Check ACCURATE_DATABASE_ID (list_databases shows the ids) and that the access token has not expired (it lasts 15 days)`, { kind, retryable: response.status >= 500 });
  }
  const host = normalizeHost(body.host);
  if (!host) throw new PluginError("ACCURATE returned a server address that is not an accurate.id host; refusing to send your token there", { kind: "api_error", retryable: false });
  return { session: body.session, host };
}
