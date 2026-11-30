#!/usr/bin/env node
/**
 * One-time connect command: saves the OAuth tokens social-publisher (and short-video) post with.
 *
 *   node bin/connect.mjs <youtube|tiktok|instagram> [--port N] [--redirect-uri URI] [--paste] [--scopes a,b] [--page-id ID]
 *
 * It prints the consent address, waits up to 5 minutes for the browser to come back to the local redirect, and
 * writes `<platform>.json` (mode 0600) to SOCIAL_PUBLISHER_TOKEN_DIR (default ~/.graphrt/social-publisher). It reads
 * the same variables as the plugin, so run it with them set, e.g. `node --env-file=<your env file> bin/connect.mjs youtube`.
 * See docs/owner-setup.md. Tokens are never printed.
 */
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr, env, exit, argv } from "node:process";
import { connectPlatform } from "../lib/connect.mjs";
import { parseRedirect, startLoopbackReceiver } from "../lib/loopback.mjs";
import { createTokenStore, resolveTokenDirectory } from "../lib/social-token-store.mjs";
import { SOCIAL_PLATFORMS } from "../lib/social-post.mjs";

const USAGE = `Usage: node bin/connect.mjs <${SOCIAL_PLATFORMS.join("|")}> [options]

  --port N            local port for the redirect (youtube: any free one; tiktok: 8766; instagram: 8767)
  --redirect-uri URI  the redirect registered with the app, when it is not the default
  --paste             do not listen: paste the address the browser ends up on
  --scopes a,b        scopes to ask for instead of the defaults
  --page-id ID        instagram: the Facebook Page whose Instagram account to connect
`;

/**
 * Parses the command line.
 *
 * @param args - Arguments after the script (string[])
 * @returns `{platform, port, redirectUri, paste, scopes, pageId, help}` (object)
 * @throws Error - On an unknown option or a bad value
 */
export function parseArguments(args) {
  const options = { paste: false, help: false };
  const rest = [...args];
  while (rest.length > 0) {
    const argument = rest.shift();
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--paste") options.paste = true;
    else if (argument === "--port") {
      const port = Number(rest.shift());
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port needs a number from 1 to 65535");
      options.port = port;
    } else if (argument === "--redirect-uri") options.redirectUri = requireValue(rest.shift(), argument);
    else if (argument === "--scopes") options.scopes = requireValue(rest.shift(), argument).split(/[\s,]+/).filter(Boolean);
    else if (argument === "--page-id") options.pageId = requireValue(rest.shift(), argument);
    else if (!argument.startsWith("-") && !options.platform) options.platform = argument;
    else throw new Error(`Unknown option ${argument}`);
  }
  return options;
}

function requireValue(value, option) {
  if (!value || value.startsWith("--")) throw new Error(`${option} needs a value`);
  return value;
}

async function openRedirect({ port, path, hosts, hostName, redirectUri, paste }) {
  if (paste) {
    const uri = redirectUri ?? `http://${hostName}:${port || 8765}${path}`;
    return {
      redirectUri: uri,
      close: async () => {},
      waitForCode: async ({ state }) => {
        stderr.write(`After you allow access, the browser goes to ${uri}... (it may say the page cannot be reached).\n`);
        const reader = createInterface({ input: stdin, output: stderr });
        try {
          return parseRedirect(await reader.question("Paste the whole address from the address bar here: "), state);
        } finally {
          reader.close();
        }
      },
    };
  }
  const receiver = await startLoopbackReceiver({ port, path, hosts });
  const uri = redirectUri ?? `http://${hostName}:${receiver.port}${path}`;
  stderr.write(`Waiting for the browser on ${uri} (5 minutes)...\n`);
  return { redirectUri: uri, close: receiver.close, waitForCode: receiver.waitForCode };
}

async function main() {
  let options;
  try {
    options = parseArguments(argv.slice(2));
  } catch (argumentError) {
    stderr.write(`${argumentError.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help || !options.platform) {
    stdout.write(USAGE);
    return options.help ? 0 : 2;
  }
  const store = createTokenStore({ directory: resolveTokenDirectory(env) });
  try {
    const summary = await connectPlatform({ ...options, environment: env, store, openRedirect, log: (text) => stdout.write(`${text}\n`) });
    stdout.write(`Connected ${summary.platform}${summary.account?.name ? ` as ${summary.account.name}` : ""}${summary.account?.id ? ` (${summary.account.id})` : ""}.\n`);
    stdout.write(`Tokens saved to ${summary.token_file} (readable only by you).\n`);
    if (summary.refresh_token_expires_at) stdout.write(`The connection is valid until ${summary.refresh_token_expires_at.slice(0, 10)}.\n`);
    if (summary.platform === "instagram" && summary.access_token_expires_at) stdout.write(`The user token lasts until ${summary.access_token_expires_at.slice(0, 10)}; after that the Page token (no expiry) is used.\n`);
    stdout.write("Next: run the check_publishing operation to verify it.\n");
    return 0;
  } catch (connectError) {
    stderr.write(`Not connected: ${connectError.message}\n`);
    return 1;
  }
}

// Run only as a command, not when a test imports parseArguments.
if (/(^|[\\/])connect\.mjs$/.test(argv[1] ?? "")) {
  exit(await main());
}
