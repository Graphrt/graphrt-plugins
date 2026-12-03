/**
 * Reading public repositories without a token, for the `release_published` trigger only.
 *
 * GitHub answers anonymous reads of public data, so watching releases of a public repository needs no token. Every
 * other operation still needs one: without a token its client throws the same `auth_error` as before. A client
 * built without a token carries `anonymous: true` and `requestPublic`, which sends a request with no Authorization
 * header; wait_for_release is the only caller of it.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

/** GitHub allows 60 requests an hour to an IP address without a token; the watch keeps 20 of them spare. */
export const ANONYMOUS_REQUESTS_PER_HOUR = 40;

const MISSING_TOKEN_MESSAGE = (envName) => `No credential: set the ${envName} environment variable (and allow it in permissions.env)`;

/**
 * Seconds to leave between two looks at all watched repositories when there is no token, so the requests stay
 * under ANONYMOUS_REQUESTS_PER_HOUR: one look costs one request per repository.
 *
 * @param repoCount - Number of watched repositories (number)
 * @param pollIntervalSeconds - The interval asked for (number)
 * @returns Seconds, never below pollIntervalSeconds (number)
 */
export function anonymousIntervalSeconds(repoCount, pollIntervalSeconds) {
  return Math.max(pollIntervalSeconds, Math.ceil((3600 * repoCount) / ANONYMOUS_REQUESTS_PER_HOUR));
}

/**
 * Lets a plugin definition run without a token: the credential resolves to null when none is set, and the client
 * then refuses every request except `requestPublic`.
 *
 * @param pluginDefinition - Definition from defineRestPlugin (object)
 * @param tokenEnv - Name of the token env var (string)
 * @returns A new definition (object)
 */
export function withAnonymousPublicReads(pluginDefinition, tokenEnv) {
  const missingToken = () => new PluginError(MISSING_TOKEN_MESSAGE(tokenEnv), { kind: "auth_error" });
  const resolveAccessToken = ({ environment, nodeToken }) => {
    const envToken = typeof environment?.[tokenEnv] === "string" ? environment[tokenEnv].trim() : "";
    if (!nodeToken && !envToken) return null;
    return pluginDefinition.resolveAccessToken({ environment, nodeToken });
  };
  const createClient = (clientOptions) => {
    const client = pluginDefinition.createClient(clientOptions);
    if (clientOptions.accessToken) return client;
    const publicClient = client.clientFor(client.baseUrl, false);
    const refuse = async () => { throw missingToken(); };
    return {
      anonymous: true,
      request: refuse,
      requestWithHeaders: refuse,
      clientFor: () => { throw missingToken(); },
      requestPublic: publicClient.request,
    };
  };
  return { ...pluginDefinition, resolveAccessToken, createClient };
}
