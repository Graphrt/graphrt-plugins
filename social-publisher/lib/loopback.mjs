/**
 * The local redirect receiver of the connect command: a tiny HTTP server on the loopback address that waits for
 * the provider to send the browser back with `?code=...&state=...`. It listens only on 127.0.0.1 (and ::1 for a
 * "localhost" redirect), answers one page, and is closed right after.
 *
 * When the browser cannot reach it (another machine, a firewall), the owner can paste the address the browser
 * ended up on instead: parseRedirect reads the code from it.
 */
import { createServer as defaultCreateServer } from "node:http";

const SUCCESS_PAGE = "<!doctype html><meta charset=utf-8><title>Connected</title><p>Connected. You can close this tab and go back to the terminal.</p>";
const FAILURE_PAGE = "<!doctype html><meta charset=utf-8><title>Not connected</title><p>The connection was not made. Go back to the terminal for the reason.</p>";

/**
 * Reads the authorization code from a redirect URL (what the receiver got, or what the owner pasted).
 *
 * @param rawUrl - The full redirect URL (string)
 * @param expectedState - The state sent with the consent URL (string)
 * @returns `{code}` (object)
 * @throws Error - When the provider reported an error, the state does not match, or there is no code
 */
export function parseRedirect(rawUrl, expectedState) {
  let url;
  try {
    url = new URL(String(rawUrl).trim());
  } catch {
    throw new Error("That is not a URL; paste the whole address from the browser's address bar");
  }
  const error = url.searchParams.get("error");
  if (error) throw new Error(`The provider refused: ${error}${url.searchParams.get("error_description") ? ` (${url.searchParams.get("error_description")})` : ""}`);
  if (url.searchParams.get("state") !== expectedState) throw new Error("The state in the redirect does not match this connect run; start the connect command again");
  const code = url.searchParams.get("code");
  if (!code) throw new Error("The redirect has no code");
  return { code };
}

/**
 * Starts the receiver.
 *
 * @param options - `{port, path, hosts, createServer}`; port 0 picks a free one, hosts default to ["127.0.0.1"] (object)
 * @returns `{port, waitForCode({state, timeoutMs, signal}), close()}` (Promise<object>)
 */
export async function startLoopbackReceiver({ port = 0, path = "/", hosts = ["127.0.0.1"], createServer = defaultCreateServer }) {
  let settle = null;
  const handler = (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== path || !settle) {
      response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    try {
      const result = parseRedirect(url.toString(), settle.state);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(SUCCESS_PAGE);
      settle.resolve(result);
    } catch (redirectError) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(FAILURE_PAGE);
      // A stray request with a wrong state is ignored; a provider error ends the wait.
      if (url.searchParams.get("error")) settle.reject(redirectError);
    }
  };
  const servers = [];
  let boundPort = port;
  for (const [index, host] of hosts.entries()) {
    const server = createServer(handler);
    try {
      await listen(server, boundPort, host);
    } catch (listenError) {
      if (index === 0) throw new Error(`Port ${boundPort} on ${host} is not free (${listenError.code ?? listenError.message}); pass --port with another one and register that redirect`);
      continue; // ::1 is optional
    }
    boundPort = server.address().port;
    servers.push(server);
  }
  const close = () => Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));
  return {
    port: boundPort,
    close,
    waitForCode: ({ state, timeoutMs, signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new Error(`No answer from the browser within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      const onAbort = () => finish(reject, new Error("Cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      function finish(done, value) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        settle = null;
        done(value);
      }
      settle = { state, resolve: (value) => finish(resolve, value), reject: (value) => finish(reject, value) };
    }),
  };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}
