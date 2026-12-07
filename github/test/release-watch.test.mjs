/**
 * The release_published trigger: wait_for_release over a fake GitHub (no network), with a fake clock.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { buildManifestTriggers } from "../../scripts/lib/plugin-triggers.mjs";
import { pluginDefinition } from "../definition.mjs";
import { anonymousIntervalSeconds } from "../lib/anonymous-access.mjs";
import { createWaitForReleaseOperation, decodeCursor, encodeCursor, MAX_NOTES_CHARS, resolveRepos } from "../lib/release-watch.mjs";

const AS_NODE = { source: "node" };
const ENVIRONMENT = { GITHUB_TOKEN: "fake-token", GITHUB_WATCH_REPOS: "octo/hello" };
const SHORT = { timeout_seconds: 1, poll_interval_seconds: 5 };

function release(id, tag, extra = {}) {
  return {
    id, tag_name: tag, name: `Release ${tag}`, body: `Notes of ${tag}`, html_url: `https://github.com/octo/hello/releases/tag/${tag}`,
    draft: false, prerelease: false, published_at: `2026-11-${String(10 + id).padStart(2, "0")}T10:00:00Z`, author: { login: "octocat" }, ...extra,
  };
}

// A call that finds nothing new looks again after the poll interval, so the last response repeats.
function run(responses, environment = ENVIRONMENT) {
  const fetchImpl = createRecordingFetch([...responses, ...Array.from({ length: 5 }, () => responses.at(-1))].map((body) => ({ body })));
  const runOperation = createOperationRunner(pluginDefinition, environment, { fetchImpl });
  return { fetchImpl, watch: (args) => runOperation("wait_for_release", { ...SHORT, ...args }, AS_NODE) };
}

test("the first call notes the existing releases, returns no event and asks GitHub for the releases of the repo", async () => {
  const { fetchImpl, watch } = run([[release(2, "v1.1.0"), release(1, "v1.0.0")]]);
  const { data } = await watch({});
  assert.deepEqual(data.events, []);
  assert.deepEqual(decodeCursor(data.cursor).seen, { "octo/hello": [2, 1] });
  assert.equal(fetchImpl.calls[0].method, "GET");
  assert.equal(fetchImpl.calls[0].url, "https://api.github.com/repos/octo/hello/releases?per_page=50");
  assert.equal(fetchImpl.calls[0].headers.authorization, "Bearer fake-token");
});

test("a new release is one event with tag, name, notes and url; the next call does not repeat it", async () => {
  const first = run([[release(1, "v1.0.0")]]);
  const { data: started } = await first.watch({});
  const second = run([[release(2, "v1.1.0"), release(1, "v1.0.0")], [release(2, "v1.1.0"), release(1, "v1.0.0")]]);
  const { data } = await second.watch({ cursor: started.cursor });
  assert.deepEqual(data.events, [{
    repo: "octo/hello", release_id: 2, tag: "v1.1.0", name: "Release v1.1.0", notes: "Notes of v1.1.0", notes_truncated: false,
    url: "https://github.com/octo/hello/releases/tag/v1.1.0", prerelease: false, author: "octocat", published_at: "2026-11-12T10:00:00Z",
  }]);
  const { data: again } = await second.watch({ cursor: data.cursor });
  assert.deepEqual(again.events, []);
});

test("several new releases come oldest first, one event each", async () => {
  const { data: started } = await run([[release(1, "v1.0.0")]]).watch({});
  const { data } = await run([[release(3, "v1.2.0"), release(2, "v1.1.0"), release(1, "v1.0.0")]]).watch({ cursor: started.cursor });
  assert.deepEqual(data.events.map((event) => event.tag), ["v1.1.0", "v1.2.0"]);
});

test("drafts never fire; prereleases fire only with include_prereleases (argument or GITHUB_WATCH_PRERELEASES)", async () => {
  const { data: started } = await run([[release(1, "v1.0.0")]]).watch({});
  const page = [release(4, "v2.0.0-draft", { draft: true }), release(3, "v2.0.0-rc", { prerelease: true }), release(2, "v1.1.0"), release(1, "v1.0.0")];
  const stable = await run([page]).watch({ cursor: started.cursor });
  assert.deepEqual(stable.data.events.map((event) => event.tag), ["v1.1.0"]);
  const { data: startedWith } = await run([[release(1, "v1.0.0")]]).watch({ include_prereleases: true });
  const withPrereleases = await run([page]).watch({ cursor: startedWith.cursor, include_prereleases: true });
  assert.deepEqual(withPrereleases.data.events.map((event) => [event.tag, event.prerelease]), [["v1.1.0", false], ["v2.0.0-rc", true]]);
  const environment = { ...ENVIRONMENT, GITHUB_WATCH_PRERELEASES: "true" };
  const { data: startedFromEnvironment } = await run([[release(1, "v1.0.0")]], environment).watch({});
  assert.equal((await run([page], environment).watch({ cursor: startedFromEnvironment.cursor })).data.events.length, 2);
});

test("tag_prefix keeps one product of a repository that releases several (GITHUB_WATCH_TAG_PREFIX too)", async () => {
  const { data: started } = await run([[release(1, "app-v1.0.0")]]).watch({ tag_prefix: "app-v" });
  const page = [release(3, "docs-v9.0.0"), release(2, "app-v1.1.0"), release(1, "app-v1.0.0")];
  const { data } = await run([page]).watch({ cursor: started.cursor, tag_prefix: "app-v" });
  assert.deepEqual(data.events.map((event) => event.tag), ["app-v1.1.0"]);
  const environment = { ...ENVIRONMENT, GITHUB_WATCH_TAG_PREFIX: "docs-v" };
  const { data: startedFromEnvironment } = await run([[release(1, "docs-v8.0.0")]], environment).watch({});
  assert.deepEqual((await run([page], environment).watch({ cursor: startedFromEnvironment.cursor })).data.events.map((event) => event.tag), ["docs-v9.0.0"]);
});

test("changing the filter starts over silently instead of replaying old releases", async () => {
  const { data: started } = await run([[release(2, "v1.1.0"), release(1, "v1.0.0")]]).watch({});
  const { data } = await run([[release(2, "v1.1.0"), release(1, "v1.0.0")]]).watch({ cursor: started.cursor, tag_prefix: "v" });
  assert.deepEqual(data.events, []);
});

test("several repositories: one added later is only noted; an error names the repository", async () => {
  const { data: started } = await run([[release(1, "v1.0.0")]]).watch({ repos: ["octo/hello"] });
  const both = run([[release(2, "v1.1.0"), release(1, "v1.0.0")], [{ ...release(7, "a-v1"), html_url: "https://github.com/octo/other/releases/tag/a-v1" }]]);
  const { data } = await both.watch({ cursor: started.cursor, repos: ["octo/hello", "octo/other"] });
  assert.deepEqual(data.events.map((event) => [event.repo, event.tag]), [["octo/hello", "v1.1.0"]]);
  assert.deepEqual(decodeCursor(data.cursor).seen, { "octo/hello": [2, 1], "octo/other": [7] });
  const failing = createRecordingFetch([{ status: 404, body: { message: "Not Found" } }]);
  const runOperation = createOperationRunner(pluginDefinition, ENVIRONMENT, { fetchImpl: failing });
  await assert.rejects(runOperation("wait_for_release", { repos: ["octo/missing"], ...SHORT }, AS_NODE), (error) => error.kind === "not_found" && error.message.startsWith("octo/missing: "));
});

test("with nothing new the watch looks again after each poll interval until the timeout, then returns no event and the cursor", async () => {
  let clock = 0;
  const sleeps = [];
  const operation = createWaitForReleaseOperation({ now: () => clock, sleep: async (milliseconds) => { sleeps.push(milliseconds); clock += milliseconds; } });
  const requested = [];
  const client = { request: async ({ path }) => { requested.push(path); return [release(1, "v1.0.0")]; } };
  const { data } = await operation.run({ client, args: { timeout_seconds: 70, poll_interval_seconds: 30 }, environment: ENVIRONMENT, signal: undefined });
  assert.deepEqual(sleeps, [30000, 30000, 10000]);
  assert.deepEqual(requested, Array(4).fill("/repos/octo/hello/releases"));
  assert.deepEqual(data.events, []);
  assert.equal(typeof data.cursor, "string");
});

test("a release that appears while waiting is returned at once", async () => {
  let clock = 0;
  const pages = [[release(1, "v1.0.0")], [release(1, "v1.0.0")], [release(2, "v1.1.0"), release(1, "v1.0.0")]];
  const operation = createWaitForReleaseOperation({ now: () => clock, sleep: async (milliseconds) => { clock += milliseconds; } });
  const client = { request: async () => pages.shift() };
  const { data } = await operation.run({ client, args: { timeout_seconds: 90, poll_interval_seconds: 30 }, environment: ENVIRONMENT });
  assert.deepEqual(data.events.map((event) => event.tag), ["v1.1.0"]);
  assert.equal(clock, 60000, "the first look only noted v1.0.0; v1.1.0 showed up at the third look, 60 s later");
});

test("very long release notes are cut and flagged", async () => {
  const { data: started } = await run([[release(1, "v1.0.0")]]).watch({});
  const long = release(2, "v1.1.0", { body: "x".repeat(MAX_NOTES_CHARS + 10) });
  const { data } = await run([[long, release(1, "v1.0.0")]]).watch({ cursor: started.cursor });
  assert.equal(data.events[0].notes_truncated, true);
  assert.equal(data.events[0].notes.length, MAX_NOTES_CHARS + 1);
});

test("a damaged or foreign cursor starts the watch over instead of failing", async () => {
  for (const cursor of ["garbage", "ghr1.@@@", encodeCursor({ filter: "x", seen: {} }).slice(0, -3), "mn1.abc"]) {
    const { data } = await run([[release(1, "v1.0.0")]]).watch({ cursor });
    assert.deepEqual(data.events, [], cursor);
  }
});

test("repositories: argument beats GITHUB_WATCH_REPOS; none, malformed or too many are invalid_input", () => {
  assert.deepEqual(resolveRepos(["a/b", "a/b", "c/d"], { GITHUB_WATCH_REPOS: "x/y" }), ["a/b", "c/d"]);
  assert.deepEqual(resolveRepos(undefined, { GITHUB_WATCH_REPOS: " x/y , z/w " }), ["x/y", "z/w"]);
  assert.deepEqual(resolveRepos("", { GITHUB_WATCH_REPOS: "x/y" }), ["x/y"]);
  for (const bad of [[], ["noslash"], ["a/b/c"], ["../x"], ["a/.."], ["a b/c"], Array.from({ length: 11 }, (_, index) => `o/r${index}`)]) {
    assert.throws(() => resolveRepos(bad, {}), (error) => error.kind === "invalid_input", JSON.stringify(bad));
  }
});

test("a bad include_prereleases value is invalid_input and no request goes out", async () => {
  const { fetchImpl, watch } = run([[]]);
  await assert.rejects(watch({ include_prereleases: "maybe" }), (error) => error.kind === "invalid_input");
  assert.equal(fetchImpl.calls.length, 0);
});

test("an authentication failure is an auth_error naming the repository", async () => {
  const failing = createRecordingFetch([{ status: 401, body: { message: "Bad credentials" } }]);
  const runOperation = createOperationRunner(pluginDefinition, ENVIRONMENT, { fetchImpl: failing });
  await assert.rejects(runOperation("wait_for_release", SHORT, AS_NODE), (error) => error.kind === "auth_error" && error.message.startsWith("octo/hello: "));
});

test("the manifest declares the trigger on the watch node, which is not an agent tool, and the new envs", () => {
  const manifest = buildManifest(pluginDefinition);
  const triggers = buildManifestTriggers(pluginDefinition);
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].id, "release_published");
  assert.equal(triggers[0].watch, "github.wait_for_release");
  assert.deepEqual(triggers[0].config, { timeout_seconds: 60 });
  assert.ok(manifest.nodes.some((node) => node.kind === "github.wait_for_release"));
  assert.ok(!manifest.tools.some((tool) => tool.name === "wait_for_release"));
  for (const name of ["GITHUB_WATCH_REPOS", "GITHUB_WATCH_TAG_PREFIX", "GITHUB_WATCH_PRERELEASES"]) assert.ok(manifest.permissions.env.includes(name), name);
  assert.equal(manifest.tools.at(-1).name, "api_request");
});

test("an agent tool call to wait_for_release is refused", async () => {
  const fetchImpl = createRecordingFetch([]);
  const runOperation = createOperationRunner(pluginDefinition, ENVIRONMENT, { fetchImpl });
  await assert.rejects(runOperation("wait_for_release", SHORT, { source: "tool" }), (error) => error.kind === "invalid_input");
  assert.equal(fetchImpl.calls.length, 0);
});

// --- no token: public repositories are read anonymously ---------------------------------------------

const NO_TOKEN = { GITHUB_WATCH_REPOS: "octo/hello" };

test("without a token no Authorization header is sent and a new release still becomes an event", async () => {
  const first = run([[release(1, "v1.0.0")]], NO_TOKEN);
  const { data: started } = await first.watch({});
  assert.equal(first.fetchImpl.calls[0].headers.authorization, undefined);
  const second = run([[release(2, "v1.1.0"), release(1, "v1.0.0")]], NO_TOKEN);
  // The cursor's last-look time is dropped so the second call looks at once instead of waiting out the anonymous spacing.
  const { data } = await second.watch({ cursor: encodeCursor(decodeCursor(started.cursor) && { ...decodeCursor(started.cursor), lookedAt: undefined }) });
  assert.deepEqual(data.events.map((event) => event.tag), ["v1.1.0"]);
  assert.ok(second.fetchImpl.calls.every((call) => call.headers.authorization === undefined));
});

test("with a token the Authorization header is still sent", async () => {
  const { fetchImpl, watch } = run([[release(1, "v1.0.0")]]);
  await watch({});
  assert.equal(fetchImpl.calls[0].headers.authorization, "Bearer fake-token");
});

test("a blank token counts as no token", async () => {
  const { fetchImpl, watch } = run([[release(1, "v1.0.0")]], { ...NO_TOKEN, GITHUB_TOKEN: "   " });
  await watch({});
  assert.equal(fetchImpl.calls[0].headers.authorization, undefined);
});

test("an anonymous 403 with the rate limit used up is rate_limited, names the repository and suggests a token", async () => {
  const resetSeconds = Math.floor(Date.now() / 1000) + 3000;
  const failing = createRecordingFetch([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) }, body: { message: "API rate limit exceeded for 203.0.113.9." } }]);
  const runOperation = createOperationRunner(pluginDefinition, NO_TOKEN, { fetchImpl: failing });
  await assert.rejects(runOperation("wait_for_release", SHORT, AS_NODE), (error) => (
    error.kind === "rate_limited" && error.retryable === true
    && error.message.startsWith("octo/hello: ") && error.message.includes("without a token") && error.message.includes("Add a GitHub token")
    && !/GITHUB_TOKEN environment/.test(error.message)
  ));
});

test("a rate limit with a token keeps GitHub's own message", async () => {
  const resetSeconds = Math.floor(Date.now() / 1000) + 3000;
  const failing = createRecordingFetch([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) }, body: { message: "API rate limit exceeded for user ID 1." } }]);
  const runOperation = createOperationRunner(pluginDefinition, ENVIRONMENT, { fetchImpl: failing });
  await assert.rejects(runOperation("wait_for_release", SHORT, AS_NODE), (error) => error.kind === "rate_limited" && error.message.includes("API rate limit exceeded for user ID 1."));
});

test("a 404 without a token says the repository is private or not found and points to the token setting", async () => {
  const failing = createRecordingFetch([{ status: 404, body: { message: "Not Found" } }]);
  const runOperation = createOperationRunner(pluginDefinition, { GITHUB_WATCH_REPOS: "octo/secret" }, { fetchImpl: failing });
  await assert.rejects(runOperation("wait_for_release", SHORT, AS_NODE), (error) => (
    error.kind === "not_found" && error.message.startsWith("octo/secret: this repository is private or was not found") && error.message.includes("GitHub token")
  ));
});

test("without a token the looks are spaced to stay under 60 requests an hour, also from one call to the next", async () => {
  let clock = 1_000_000;
  const sleeps = [];
  const operation = createWaitForReleaseOperation({ now: () => clock, sleep: async (milliseconds) => { sleeps.push(milliseconds); clock += milliseconds; } });
  const requested = [];
  const client = { anonymous: true, requestPublic: async ({ path }) => { requested.push([clock, path]); return [release(1, "v1.0.0")]; } };
  const environment = { GITHUB_WATCH_REPOS: "octo/hello" };
  // One repository: at least 90 s between looks (40 requests an hour), also when a 60 s call ends before the next look is due.
  let cursor;
  for (let call = 0; call < 4; call += 1) {
    const { data } = await operation.run({ client, args: { timeout_seconds: 60, poll_interval_seconds: 30, cursor }, environment });
    cursor = data.cursor;
  }
  const lookTimes = requested.map(([time]) => time);
  assert.equal(lookTimes.length, 3, "four 60 s calls cover 240 s: looks at 0, 90 and 180 s");
  assert.deepEqual(lookTimes.slice(1).map((time, index) => time - lookTimes[index]), [90000, 90000]);
  assert.ok(sleeps.every((milliseconds) => milliseconds > 0));
});

test("the anonymous interval grows with the number of watched repositories", () => {
  assert.equal(anonymousIntervalSeconds(1, 30), 90);
  assert.equal(anonymousIntervalSeconds(2, 30), 180);
  assert.equal(anonymousIntervalSeconds(10, 30), 900);
  assert.equal(anonymousIntervalSeconds(1, 300), 300, "a longer interval asked for is kept");
  for (const repos of [1, 3, 10]) assert.ok(3600 / anonymousIntervalSeconds(repos, 30) * repos <= 40);
});

test("the anonymous cursor remembers the last look; a token's cursor does not", async () => {
  const anonymous = await run([[release(1, "v1.0.0")]], NO_TOKEN).watch({});
  assert.ok(Number.isFinite(decodeCursor(anonymous.data.cursor).lookedAt));
  const withToken = await run([[release(1, "v1.0.0")]]).watch({});
  assert.equal(decodeCursor(withToken.data.cursor).lookedAt, undefined);
});

test("every other operation still needs a token: without one it is an auth_error and no request goes out", async () => {
  const fetchImpl = createRecordingFetch([]);
  const runOperation = createOperationRunner(pluginDefinition, {}, { fetchImpl });
  for (const [name, args] of [["get_repo", { owner: "octo", repo: "hello" }], ["list_releases", { owner: "octo", repo: "hello" }], ["get_authenticated_user", {}], ["api_request", { path: "/repos/octo/hello" }]]) {
    await assert.rejects(runOperation(name, args, AS_NODE), (error) => error.kind === "auth_error" && error.message.includes("GITHUB_TOKEN"), name);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test("a cursor for 10 long-named repositories with 50 releases each is still read back (not dropped silently)", () => {
  const seen = {};
  for (let index = 0; index < 10; index += 1) {
    seen[`${"organization".padEnd(60, "o")}${index}/${"repository".padEnd(80, "r")}${index}`] = Array.from({ length: 50 }, (_, offset) => 300000000 + index * 1000 + offset);
  }
  const cursor = encodeCursor({ filter: "[\"\",false]", seen, lookedAt: 1780000000000 });
  assert.ok(cursor.length > 8192, "this case used to exceed the old limit");
  assert.deepEqual(decodeCursor(cursor)?.seen, seen);
});
