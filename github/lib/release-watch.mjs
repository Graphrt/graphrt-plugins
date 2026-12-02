/**
 * wait_for_release: the `release_published` trigger's watch step (a host such as graphrt Desktop calls it again and
 * again; one new release is one event, which starts one run).
 *
 * Which repositories to watch comes from the `repos` argument or, because Desktop passes a trigger only the
 * `config` of the manifest, from GITHUB_WATCH_REPOS (set once in the plugin's settings). The first call only
 * notes the releases that exist and returns no event, so a new trigger never replays old releases.
 * Read-only: it only lists releases, so it is a node and never an agent tool.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { pathSegment } from "./shared/path.mjs";
import { sleepUnlessCancelled } from "./shared/sleep.mjs";

export const WATCH_REPOS_ENV = "GITHUB_WATCH_REPOS";
export const WATCH_TAG_PREFIX_ENV = "GITHUB_WATCH_TAG_PREFIX";
export const WATCH_PRERELEASES_ENV = "GITHUB_WATCH_PRERELEASES";
export const MAX_WAIT_SECONDS = 90;
export const MAX_WATCHED_REPOS = 10;
export const MAX_NOTES_CHARS = 50000;

const CURSOR_PREFIX = "ghr1.";
const MAX_CURSOR_CHARS = 8192;
const RELEASES_PER_PAGE = 50;
const REPO_PATTERN = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

const invalidInput = (message) => new PluginError(message, { kind: "invalid_input" });

/**
 * Reads a boolean from a workflow argument or an env string ("true", "1", "yes" and the like); empty means unset.
 *
 * @param value - Argument or env value (boolean | string | undefined)
 * @param label - Name for the error message (string)
 * @returns true, false, or undefined when unset (boolean | undefined)
 * @throws PluginError kind `invalid_input` - When the text is neither true nor false
 */
export function readFlag(value, label) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  throw invalidInput(`\`${label}\` must be true or false`);
}

/**
 * The repositories to watch, as `owner/repo`, in the order given and without repeats.
 *
 * @param reposArgument - The `repos` argument: an array or a comma-separated string (optional)
 * @param environment - Environment variables (object)
 * @returns Repositories (string[])
 * @throws PluginError kind `invalid_input` - None given, one malformed, or more than MAX_WATCHED_REPOS
 */
export function resolveRepos(reposArgument, environment) {
  const given = reposArgument === undefined || reposArgument === null || reposArgument === "" || (Array.isArray(reposArgument) && reposArgument.length === 0)
    ? environment?.[WATCH_REPOS_ENV]
    : reposArgument;
  const entries = (Array.isArray(given) ? given : String(given ?? "").split(",")).map((entry) => String(entry).trim()).filter(Boolean);
  const repos = [...new Set(entries)];
  if (repos.length === 0) throw invalidInput(`Name the repositories to watch: the \`repos\` argument (e.g. "owner/repo") or ${WATCH_REPOS_ENV}`);
  if (repos.length > MAX_WATCHED_REPOS) throw invalidInput(`At most ${MAX_WATCHED_REPOS} repositories can be watched in one trigger`);
  for (const repo of repos) {
    if (!REPO_PATTERN.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) throw invalidInput(`\`${repo}\` is not a repository; write it as owner/repo`);
  }
  return repos;
}

/**
 * Cursor text: the filter in force and, per repository, the ids of the matching releases already seen.
 *
 * @param state - `{filter, seen}` (object)
 * @returns Cursor (string)
 */
export function encodeCursor(state) {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify({ f: state.filter, s: state.seen }), "utf8").toString("base64url");
}

/**
 * Reads a cursor back. A cursor that is not this trigger's, or is damaged, gives null: the watch then starts over
 * silently (an error would make the host retry the same stored cursor for ever).
 *
 * @param cursor - Cursor text (string, optional)
 * @returns `{filter, seen}` or null (object | null)
 */
export function decodeCursor(cursor) {
  if (typeof cursor !== "string" || !cursor.startsWith(CURSOR_PREFIX) || cursor.length > MAX_CURSOR_CHARS) return null;
  try {
    const state = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
    const validSeen = state && typeof state.s === "object" && state.s !== null && !Array.isArray(state.s)
      && Object.values(state.s).every((ids) => Array.isArray(ids) && ids.every((id) => Number.isSafeInteger(id)));
    return typeof state?.f === "string" && validSeen ? { filter: state.f, seen: state.s } : null;
  } catch {
    return null;
  }
}

function matchingReleases(releases, { tagPrefix, includePrereleases }) {
  if (!Array.isArray(releases)) throw new PluginError("GitHub returned something other than a list of releases", { kind: "api_error", retryable: true });
  return releases.filter((release) => (
    Number.isSafeInteger(release?.id)
    && release.draft !== true
    && (includePrereleases || release.prerelease !== true)
    && (!tagPrefix || String(release.tag_name ?? "").startsWith(tagPrefix))
  ));
}

/**
 * The event of one release: the fields a run's `start` node can read.
 *
 * @param repo - `owner/repo` (string)
 * @param release - A release from the GitHub API (object)
 * @returns Event (object)
 */
export function describeRelease(repo, release) {
  const notes = typeof release.body === "string" ? release.body : "";
  const truncated = notes.length > MAX_NOTES_CHARS;
  return {
    repo,
    release_id: release.id,
    tag: release.tag_name ?? "",
    name: release.name || release.tag_name || "",
    notes: truncated ? `${notes.slice(0, MAX_NOTES_CHARS)}…` : notes,
    notes_truncated: truncated,
    url: release.html_url ?? "",
    prerelease: release.prerelease === true,
    author: release.author?.login ?? "",
    published_at: release.published_at ?? release.created_at ?? "",
  };
}

const publishedMs = (event) => {
  const milliseconds = Date.parse(event.published_at);
  return Number.isFinite(milliseconds) ? milliseconds : 0;
};

async function listReleases(client, repo, signal) {
  const [owner, name] = repo.split("/");
  try {
    return await client.request({ method: "GET", path: `/repos/${pathSegment(owner)}/${pathSegment(name)}/releases`, query: { per_page: RELEASES_PER_PAGE }, signal, timeoutMs: 15000 });
  } catch (requestError) {
    if (!(requestError instanceof PluginError)) throw requestError;
    const failure = new PluginError(`${repo}: ${requestError.message}`, { kind: requestError.kind, retryable: requestError.retryable, retryAfterMs: requestError.retryAfterMs });
    failure.cause = requestError;
    throw failure;
  }
}

/**
 * One look at every watched repository: the new releases, and the cursor that remembers them.
 *
 * @param client - The plugin's API client (object)
 * @param watch - `{repos, filter: {tagPrefix, includePrereleases}, previous}` where previous is a decoded cursor or null (object)
 * @param signal - Cancellation signal (AbortSignal, optional)
 * @returns `{events, state}` (object)
 */
export async function checkReleases(client, { repos, filter, previous }, signal) {
  const filterKey = JSON.stringify([filter.tagPrefix, filter.includePrereleases]);
  const seenBefore = previous?.filter === filterKey ? previous.seen : {};
  const seen = {};
  const events = [];
  for (const repo of repos) {
    const matching = matchingReleases(await listReleases(client, repo, signal), filter);
    seen[repo] = matching.map((release) => release.id);
    // A repository with no record yet (first call, or just added to the list) only gets its releases noted.
    if (!Object.hasOwn(seenBefore, repo)) continue;
    const known = new Set(seenBefore[repo]);
    events.push(...matching.filter((release) => !known.has(release.id)).map((release) => describeRelease(repo, release)));
  }
  events.sort((first, second) => publishedMs(first) - publishedMs(second) || first.release_id - second.release_id);
  return { events, state: { filter: filterKey, seen } };
}

/**
 * Builds the wait_for_release operation, optionally with a fake clock and sleep (tests).
 *
 * @param dependencies - `{now, sleep}` (object, optional)
 * @returns Operation (object)
 */
export function createWaitForReleaseOperation(dependencies = {}) {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((milliseconds, signal) => sleepUnlessCancelled(milliseconds, signal, "Waiting was cancelled"));
  return {
    name: "wait_for_release",
    title: "Wait for a new release",
    description: `Watches the published releases of one or more repositories and returns one event per new release (the release_published trigger): tag, name, release notes, url. The first call only notes the existing releases. Drafts are skipped, prereleases only with include_prereleases. Returns no event after timeout_seconds (at most ${MAX_WAIT_SECONDS})`,
    nodeOnly: true,
    parameters: {
      type: "object",
      properties: {
        repos: { type: "array", items: { type: "string" }, maxItems: MAX_WATCHED_REPOS, description: `Repositories as owner/repo (default: ${WATCH_REPOS_ENV}, comma-separated)` },
        tag_prefix: { type: "string", description: `Only releases whose tag starts with this, e.g. "v" or "app-v" (default: ${WATCH_TAG_PREFIX_ENV})` },
        include_prereleases: { type: "boolean", description: `Also report prereleases (default: ${WATCH_PRERELEASES_ENV}, else false)` },
        cursor: { type: "string", description: "Cursor from the previous call; without it the watch starts now" },
        timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_WAIT_SECONDS, default: 60, description: `Longest wait in seconds (at most ${MAX_WAIT_SECONDS})` },
        poll_interval_seconds: { type: "integer", minimum: 5, maximum: 300, default: 30, description: "Seconds between two looks at GitHub" },
      },
    },
    run: async ({ client, args, environment, signal }) => {
      const repos = resolveRepos(args.repos, environment);
      const filter = {
        tagPrefix: (args.tag_prefix ?? environment?.[WATCH_TAG_PREFIX_ENV] ?? "").trim(),
        includePrereleases: readFlag(args.include_prereleases, "include_prereleases") ?? readFlag(environment?.[WATCH_PRERELEASES_ENV], WATCH_PRERELEASES_ENV) ?? false,
      };
      let previous = decodeCursor(args.cursor);
      const timeoutMs = args.timeout_seconds * 1000;
      const startedAt = now();
      for (;;) {
        const { events, state } = await checkReleases(client, { repos, filter, previous }, signal);
        const cursor = encodeCursor(state);
        if (events.length > 0) return { data: { events, cursor } };
        previous = decodeCursor(cursor);
        const remainingMs = timeoutMs - (now() - startedAt);
        if (remainingMs <= 0) return { data: { events: [], cursor } };
        await sleep(Math.min(args.poll_interval_seconds * 1000, remainingMs), signal);
      }
    },
  };
}

export const waitForReleaseOperation = createWaitForReleaseOperation();
