/**
 * Mekari HMAC request signing, as documented for the Talenta Data API
 * (https://documenter.getpostman.com/view/12246328/UVR5qp6v, "Authorization"):
 *   Date: <now, UTC string>
 *   Authorization: hmac username="<client id>", algorithm="hmac-sha256", headers="date request-line", signature="<s>"
 * where s = base64(HMAC-SHA256(client secret, "date: <Date>\n<METHOD> <path and query> HTTP/1.1")).
 * The client secret is the layer's credential (`auth.env`); the client id is read from `usernameEnv`.
 */
import { createHmac } from "node:crypto";
import { PluginError } from "./shared/graphrt-plugin.mjs";

/**
 * Builds the `authorize` hook of a `custom` auth.
 *
 * @param settings - `{usernameEnv}`: the env var holding the HMAC client id (object)
 * @returns `({method, url, headers, credential, environment}) => string[]` (function)
 * @throws PluginError kind `auth_error` - When the client id is not set
 */
export function createMekariAuthorize({ usernameEnv }) {
  return ({ method, url, headers, credential, environment }) => {
    const username = typeof environment?.[usernameEnv] === "string" ? environment[usernameEnv].trim() : "";
    if (!username || /["\r\n]/.test(username)) throw new PluginError(`No credential: set ${usernameEnv} to the Client ID of your Mekari Developer application`, { kind: "auth_error" });
    const parsedUrl = new URL(url);
    const requestLine = `${method.toUpperCase()} ${parsedUrl.pathname}${parsedUrl.search} HTTP/1.1`;
    const date = new Date().toUTCString();
    const signature = createHmac("sha256", credential).update(`date: ${date}\n${requestLine}`).digest("base64");
    headers.date = date;
    headers.authorization = `hmac username="${username}", algorithm="hmac-sha256", headers="date request-line", signature="${signature}"`;
    return [signature];
  };
}
