/**
 * login, logout, session_status: saved logins ("profiles").
 *
 * `login` and `logout` are node only: a person starts them on purpose, and an agent can never open a login window or
 * delete a login. `session_status` is a read; for an agent it only answers for the profiles the owner offered to tools.
 * Nothing here returns a cookie, a token or a typed value: counts, domain names and dates only.
 */
import { permissionDenied } from "../lib/errors.mjs";
import { parseSessionKey } from "../lib/profile-crypto.mjs";
import { assertProfileName, summarizeStorageState } from "../lib/profile-store.mjs";
import { PluginError } from "../lib/shared/graphrt-plugin.mjs";

const PROFILE_PROPERTY = {
  type: "string",
  description: "Name of the saved login: 1 to 40 lower-case letters, digits or -, e.g. `dashboard-tugas`",
};

const loginOperation = {
  name: "login",
  nodeOnly: true,
  title: "Log in once by hand",
  description:
    "Open a visible browser window on a page of an allowlisted site so YOU can log in by hand (password, 2FA, everything), and save the resulting login, encrypted, under `profile`. The plugin cannot see or record what you type, takes no screenshots and streams nothing from this window. Close the window when you are logged in; then the cookies are saved. Later `open` with the same `profile` starts logged in, headless, only on the domains allowlisted now. Needs BROWSER_AUTOMATION_SESSION_KEY (the encryption key) and a screen. Use an account made for automation with minimal rights, and read the site's terms first.",
  parameters: {
    type: "object",
    properties: {
      profile: PROFILE_PROPERTY,
      url: { type: "string", description: "The site's login page: an http:// or https:// URL on an allowlisted public host. Its address is remembered to recognise a lost login later" },
      timeout_seconds: { type: "integer", minimum: 30, maximum: 900, default: 300, description: "How long the window may stay open before its login is saved and it is closed (default 300, at most 900)" },
      wait_seconds: {
        type: "integer",
        minimum: 0,
        maximum: 60,
        default: 0,
        description: "How long this step waits for you to finish (0 to 60). With 0 it returns at once and the window stays open: ask the person to confirm, then call `session_status`",
      },
    },
    required: ["profile", "url"],
  },
  run: async ({ client, args, signal }) => {
    const result = await client.logins.start({
      profile: args.profile,
      url: args.url,
      timeoutMs: (args.timeout_seconds ?? 300) * 1000,
      waitMs: (args.wait_seconds ?? 0) * 1000,
      signal,
    });
    return { data: result };
  },
};

const logoutOperation = {
  name: "logout",
  nodeOnly: true,
  title: "Delete a saved login",
  description: "Delete the saved login (the encrypted cookie file) of `profile`. It does not log you out on the site itself. Refused while a session or login window is using the profile. Deleting a profile that does not exist is not an error.",
  parameters: { type: "object", properties: { profile: PROFILE_PROPERTY }, required: ["profile"] },
  run: async ({ client, args }) => {
    const startedAt = Date.now();
    const profile = assertProfileName(args.profile);
    let result = "ok";
    try {
      const release = await client.profileStore.lock(profile);
      try {
        const deleted = await client.profileStore.remove(profile);
        return { data: { profile, deleted } };
      } finally {
        await release().catch(() => {});
      }
    } catch (failure) {
      result = failure instanceof PluginError ? failure.kind : "browser_error";
      throw failure;
    } finally {
      client.log.record({ op: "logout", profile, result, durationMs: Date.now() - startedAt });
    }
  },
};

const sessionStatusOperation = {
  name: "session_status",
  title: "Saved login status",
  description:
    "Tell whether a saved login exists, when it was last saved, for which domains, and whether it still looks usable (it has cookies that have not expired). This is a hint from the saved cookies only: no browser is started and no site is contacted, so only `open` with the profile finds out whether the site still accepts it. Also says whether a login window is open for it. Never returns cookie values.",
  parameters: { type: "object", properties: { profile: PROFILE_PROPERTY }, required: ["profile"] },
  run: async ({ client, args, source }) => {
    const startedAt = Date.now();
    const profile = assertProfileName(args.profile);
    let result = "ok";
    try {
      if (source === "tool" && !client.settings.toolProfiles.includes(profile)) {
        throw permissionDenied(`An agent may not ask about the saved login "${profile}": it is not listed in BROWSER_AUTOMATION_TOOL_PROFILES.`);
      }
      return { data: await describeProfile(client, profile) };
    } catch (failure) {
      result = failure instanceof PluginError ? failure.kind : "browser_error";
      throw failure;
    } finally {
      client.log.record({ op: "session_status", profile, result, durationMs: Date.now() - startedAt });
    }
  },
};

async function describeProfile(client, profile) {
  const login = client.logins.status(profile);
  const lastLogin = login.last ? { status: login.last.status, at: login.last.at, ...(login.last.saved ? {} : { reason: login.last.reason }) } : null;
  const file = await client.profileStore.describe(profile);
  const base = { profile, exists: file.exists, login_in_progress: login.inProgress, last_login: lastLogin };
  if (!file.exists) return { ...base, saved_at: null, bound_domains: [], cookies: 0, domains: [], looks_logged_in: false };
  // Reading what is inside needs the key; without it the answer is the setup error, never a guess.
  const stored = await client.profileStore.read(profile, parseSessionKey(client.settings.sessionKey));
  const summary = summarizeStorageState(stored.storageState);
  return {
    ...base,
    saved_at: stored.savedAt,
    bound_domains: [...stored.allowedDomains.exact, ...stored.allowedDomains.wildcardSuffixes.map((suffix) => `*.${suffix}`)],
    cookies: summary.cookies,
    domains: summary.domains,
    looks_logged_in: summary.unexpired_cookies > 0,
    note: "A hint from the saved cookies only; `open` with the profile shows whether the site still accepts them.",
  };
}

export const profileOperations = [loginOperation, logoutOperation, sessionStatusOperation];
