/**
 * Bearer auth for APIs whose access tokens are short lived (Xero 30 minutes, QuickBooks 1 hour), as a `custom` auth
 * `authorize` hook for the declarative layer. In this order it uses:
 *   1. a node's `access_token` (the layer passes it as `credential`),
 *   2. the static access token in `accessTokenEnv`,
 *   3. an OAuth2 token request (`refresh_token` grant when `refreshTokenEnv` is set, otherwise `client_credentials`),
 *      cached in memory until a minute before expiry; a rotated refresh token is kept in memory only.
 * Secrets are returned so the layer redacts them from errors and responses. This file is identical in xero and
 * quickbooks; keep the copies in step.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { createOAuthTokenSource } from "./shared/rest-oauth.mjs";

const readEnv = (environment, name) => (typeof environment?.[name] === "string" ? environment[name].trim() : "");

/**
 * Builds the `authorize` function.
 *
 * @param settings - `{accessTokenEnv, tokenUrl, clientIdEnv, clientSecretEnv, refreshTokenEnv?, scope?, clientAuth?, fetchImpl?, beforeSend?}` (object).
 *   `beforeSend({url, headers, environment})` may set extra headers (a tenant id) and throws for missing settings.
 * @returns `({url, headers, credential, environment}) => Promise<string[]>` (function)
 * @throws PluginError kind `auth_error` - When no credential is configured (the message names the env vars)
 */
export function createBearerAuthorize(settings) {
  const fetchImpl = settings.fetchImpl ?? ((...fetchArguments) => globalThis.fetch(...fetchArguments));
  return async ({ url, headers, credential, environment }) => {
    settings.beforeSend?.({ url, headers, environment });
    if (credential) {
      headers.authorization = `Bearer ${credential}`;
      return [credential];
    }
    const staticToken = readEnv(environment, settings.accessTokenEnv);
    if (staticToken) {
      headers.authorization = `Bearer ${staticToken}`;
      return [staticToken];
    }
    const clientId = readEnv(environment, settings.clientIdEnv);
    const clientSecret = readEnv(environment, settings.clientSecretEnv);
    if (!clientId || !clientSecret) {
      throw new PluginError(
        `No credential: set ${settings.accessTokenEnv} (an access token), or ${settings.clientIdEnv} and ${settings.clientSecretEnv}${settings.refreshTokenEnv ? ` with ${settings.refreshTokenEnv}` : ""} so the plugin can get tokens itself`,
        { kind: "auth_error" },
      );
    }
    const refreshToken = settings.refreshTokenEnv ? readEnv(environment, settings.refreshTokenEnv) : "";
    if (settings.refreshTokenEnv && !refreshToken) {
      throw new PluginError(`No credential: set ${settings.refreshTokenEnv} (the refresh token of your connection)`, { kind: "auth_error" });
    }
    const tokenSource = createOAuthTokenSource(
      {
        grant: refreshToken ? "refresh_token" : "client_credentials",
        tokenUrl: settings.tokenUrl,
        clientIdEnv: settings.clientIdEnv,
        clientSecretEnv: settings.clientSecretEnv,
        refreshTokenEnv: settings.refreshTokenEnv,
        scope: settings.scope,
        clientAuth: settings.clientAuth ?? "basic",
      },
      environment,
      fetchImpl,
    );
    headers.authorization = `Bearer ${await tokenSource.getAccessToken()}`;
    return tokenSource.listSecrets();
  };
}
