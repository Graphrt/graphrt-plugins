/**
 * DocuSign JWT Grant (https://developers.docusign.com/platform/auth/jwt/): the integration signs a short JWT with its
 * RSA private key (RS256) and exchanges it at the account server for a one-hour access token, acting as one user.
 * That user must have given consent once (the error `consent_required` says so).
 *
 * - Claims: iss integration key, sub user id (GUID), aud the account server host, iat, exp (10 minutes), scope.
 * - Tokens are cached in memory per (key, user, private key hash) until a minute before expiry; concurrent calls share one request.
 * - The private key and tokens are returned as secrets so they are redacted everywhere.
 * - The custom `authorize` hook has no injected fetch, so the global fetch is used (tests replace it).
 */
import { createHash, createSign } from "node:crypto";
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const DEMO_AUTH_HOST = "account-d.docusign.com";
export const PRODUCTION_AUTH_HOST = "account.docusign.com";
const SCOPE = "signature impersonation";
const TOKEN_TIMEOUT_MS = 30000;
const EXPIRY_MARGIN_MS = 60000;
const cachedTokens = new Map();
const pendingRequests = new Map();

/** Empties the token cache (for tests). */
export function clearJwtTokenCache() {
  cachedTokens.clear();
  pendingRequests.clear();
}

const base64Url = (value) => Buffer.from(value).toString("base64url");

/** The account server that matches the API host: the developer sandbox uses account-d.docusign.com. */
export function authHostFor(baseUri, environment) {
  const override = (environment?.DOCUSIGN_AUTH_SERVER ?? "").trim().toLowerCase();
  if (override) {
    if (override !== DEMO_AUTH_HOST && override !== PRODUCTION_AUTH_HOST) throw new PluginError(`DOCUSIGN_AUTH_SERVER must be ${DEMO_AUTH_HOST} or ${PRODUCTION_AUTH_HOST}`, { kind: "invalid_input" });
    return override;
  }
  return new URL(baseUri).hostname.startsWith("demo.") ? DEMO_AUTH_HOST : PRODUCTION_AUTH_HOST;
}

/** Reads the PEM from the env: the text itself (with real or `\n` line breaks), or its base64. */
export function readPrivateKey(value) {
  const text = String(value ?? "").replace(/\\n/g, "\n").trim();
  if (text.includes("-----BEGIN")) return text;
  const decoded = Buffer.from(text, "base64").toString("utf8");
  if (decoded.includes("-----BEGIN")) return decoded.trim();
  throw new PluginError("DOCUSIGN_PRIVATE_KEY must be the RSA private key in PEM form (the text starting with -----BEGIN), or that text in base64", { kind: "auth_error" });
}

/** Builds and signs the JWT assertion. */
export function buildAssertion({ integrationKey, userId, privateKey, authHost, now = Date.now() }) {
  const issuedAt = Math.floor(now / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(JSON.stringify({ iss: integrationKey, sub: userId, aud: authHost, iat: issuedAt, exp: issuedAt + 600, scope: SCOPE }));
  let signature;
  try {
    signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(privateKey).toString("base64url");
  } catch {
    throw new PluginError("DOCUSIGN_PRIVATE_KEY could not be used to sign: it must be an RSA private key in PEM form", { kind: "auth_error" });
  }
  return `${header}.${claims}.${signature}`;
}

/**
 * Returns an access token for the integration, from the cache or a new JWT exchange.
 *
 * @param settings - `{integrationKey, userId, privateKey, authHost, fetchImpl}` (object)
 * @returns `{accessToken, secrets}` (Promise<object>)
 * @throws PluginError kind `auth_error` (consent missing, key refused), `network_error` (retryable), `api_error`
 */
export async function getJwtAccessToken({ integrationKey, userId, privateKey, authHost, fetchImpl }) {
  const key = createHash("sha256").update([integrationKey, userId, authHost, privateKey].join("\n")).digest("hex");
  const secrets = [privateKey];
  const cached = cachedTokens.get(key);
  if (cached && cached.expiresAt > Date.now()) return { accessToken: cached.accessToken, secrets: [...secrets, cached.accessToken] };
  if (!pendingRequests.has(key)) {
    pendingRequests.set(key, exchange({ integrationKey, userId, privateKey, authHost, fetchImpl }).then((token) => (cachedTokens.set(key, token), token)).finally(() => pendingRequests.delete(key)));
  }
  const token = await pendingRequests.get(key);
  return { accessToken: token.accessToken, secrets: [...secrets, token.accessToken] };
}

async function exchange({ integrationKey, userId, privateKey, authHost, fetchImpl }) {
  const assertion = buildAssertion({ integrationKey, userId, privateKey, authHost });
  let response;
  let body;
  try {
    response = await fetchImpl(`https://${authHost}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    body = await response.json().catch(() => ({}));
  } catch (transportError) {
    throw new PluginError(`DocuSign token request failed: ${transportError?.cause?.message ?? transportError?.message}`, { kind: "network_error", retryable: true });
  }
  if (!response.ok || typeof body?.access_token !== "string") {
    const reason = [body?.error, body?.error_description].filter((part) => typeof part === "string").join(": ") || `HTTP ${response.status}`;
    const consentHint = body?.error === "consent_required" ? ". Open the DocuSign consent URL once as this user: https://" + authHost + "/oauth/auth?response_type=code&scope=signature%20impersonation&client_id=" + encodeURIComponent(integrationKey) + "&redirect_uri=<a redirect URI registered for the integration key>" : "";
    throw new PluginError(`DocuSign refused the JWT login (${reason})${consentHint}. Check DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID and DOCUSIGN_PRIVATE_KEY`, { kind: response.status >= 500 ? "api_error" : "auth_error", retryable: response.status >= 500 });
  }
  return { accessToken: body.access_token, expiresAt: Date.now() + Math.max(0, (Number(body.expires_in) || 3600) * 1000 - EXPIRY_MARGIN_MS) };
}
