import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNicheStore, normaliseNiche } from "../lib/niche.mjs";
import { ALL_VARIABLES, CREDENTIALS, readCredential, readSettings } from "../lib/settings.mjs";
import { AS_NODE, createRunner, withFolder } from "./helpers.mjs";

const presetFolder = new URL("../niches/", import.meta.url);

test("a minimal niche gets every default: Indonesian, 35 s, pop, OpenAI coral, all platforms, private", () => {
  const niche = normaliseNiche({ id: "kopi", name: "Kopi", topic: "Kopi Nusantara" }, "kopi.json");
  assert.equal(niche.language, "id");
  assert.equal(niche.duration_seconds, 35);
  assert.deepEqual([niche.visual.style, niche.visual.background, niche.visual.accent], ["pop", "linear", "#FACC15"]);
  assert.deepEqual([niche.voice.provider, niche.voice.voice, niche.voice.speed], ["openai", "coral", 1]);
  assert.match(niche.voice.style, /bahasa Indonesia/);
  assert.deepEqual(niche.publish, { platforms: ["youtube", "tiktok", "instagram"], visibility: "private", hashtags: [], youtube_category_id: "22" });
  assert.equal(niche.schedule, null);
});

test("an English niche gets an English voice style", () => {
  assert.match(normaliseNiche({ id: "a", name: "A", topic: "T", language: "en" }, "a.json").voice.style, /^Speak/);
});

test("every problem of a niche is named at once, unknown fields too", () => {
  assert.throws(() => normaliseNiche({
    id: "Bad Id", name: "", topic: "x", language: "fr", duration_seconds: 90, colour: "red",
    visual: { palette: ["red"], accent: "#12345" }, voice: { provider: "elevenlabs", voice: "bob" },
    publish: { platforms: ["myspace"], visibility: "unlisted", hashtags: ["no space"] }, schedule: { slots: ["monday 7pm"] },
  }, "bad.json"), (error) => {
    assert.equal(error.kind, "invalid_input");
    for (const part of ["`id`", "`name` is required", "`language`", "`duration_seconds`", "unknown field `colour`", "`visual.palette`", "`visual.accent`", "`voice.voice`", "elevenlabs_voice_id", "`publish.platforms`", "`publish.visibility`", "`publish.hashtags`", "monday 7pm"]) {
      assert.ok(error.message.includes(part), `${part} in ${error.message}`);
    }
    return true;
  });
});

test("every shipped preset is valid and its id matches its file name", async () => {
  const files = (await readdir(presetFolder)).filter((name) => name.endsWith(".json"));
  assert.deepEqual(files.sort(), ["fakta-unik.json", "space-facts.json", "tips-uang.json"]);
  for (const file of files) {
    const niche = normaliseNiche(JSON.parse(await readFile(new URL(file, presetFolder), "utf8")), file);
    assert.equal(`${niche.id}.json`, file);
    assert.ok(niche.schedule.slots.length > 0);
  }
});

test("the owner's niche wins over a preset with the same id; links and mismatched ids are refused", async () => {
  await withFolder(async (folder) => {
    await writeFile(join(folder, "fakta-unik.json"), JSON.stringify({ id: "fakta-unik", name: "Mine", topic: "Mine" }));
    await writeFile(join(folder, "wrong.json"), JSON.stringify({ id: "other", name: "W", topic: "W" }));
    await writeFile(join(folder, "target.txt"), "{}");
    await symlink(join(folder, "target.txt"), join(folder, "linked.json"));
    const store = createNicheStore(folder);
    const mine = await store.load("fakta-unik");
    assert.deepEqual([mine.name, mine.origin], ["Mine", "owner"]);
    assert.equal((await store.load("space-facts")).origin, "preset");
    await assert.rejects(store.load("wrong"), /file name and the id must match/);
    await assert.rejects(store.load("linked"), /plain file/);
    await assert.rejects(store.load("nope"), { kind: "not_found" });
    await assert.rejects(store.load("../etc/passwd"), { kind: "invalid_input" });
    const listed = await store.list();
    assert.deepEqual(listed.map((niche) => [niche.id, niche.origin, Boolean(niche.problem)]), [
      ["fakta-unik", "owner", false], ["linked", "owner", true], ["wrong", "owner", true], ["space-facts", "preset", false], ["tips-uang", "preset", false],
    ]);
  });
});

test("get_niche reports a missing niche as a problem, and a good one with platforms and next slot", async () => {
  const runOperation = createRunner({}, { now: () => Date.parse("2026-12-01T00:00:00Z") });
  const missing = await runOperation("get_niche", { niche: "nope" }, AS_NODE);
  assert.match(missing.data.problem, /No niche called "nope"/);
  const found = await runOperation("get_niche", { niche: "fakta-unik" }, AS_NODE);
  assert.equal(found.data.problem, "");
  assert.equal(found.data.platforms_text, "youtube, tiktok, instagram");
  // 2026-12-01 is a Tuesday; the next slot is Wednesday 19:00 in Jakarta (12:00 UTC).
  assert.equal(found.data.niche.next_post_at, "2026-12-02T12:00:00.000Z");
  assert.equal(found.data.niche.next_post_text, "Wed 2026-12-02 19:00 (Asia/Jakarta)");
  assert.equal(found.data.publish_dry_run, true);
  assert.match(found.data.private_means.instagram, /not uploaded/);
});

test("get_niche without a niche lists them all, without any setting", async () => {
  const result = await createRunner({})("get_niche", {}, AS_NODE);
  assert.deepEqual(result.data.niches.map((niche) => niche.id), ["fakta-unik", "space-facts", "tips-uang"]);
});

test("publishing stays a dry run unless the variable is exactly 0", () => {
  assert.equal(readSettings({}).publishDryRun, true);
  assert.equal(readSettings({ SHORT_VIDEO_PUBLISH_DRY_RUN: "false" }).publishDryRun, true);
  assert.equal(readSettings({ SHORT_VIDEO_PUBLISH_DRY_RUN: "0" }).publishDryRun, false);
  assert.deepEqual(readSettings({ COMPOSIO_ACCOUNT_IDS: "youtube=ca_1, tiktok=ca_2" }).composio.connectedAccounts, { youtube: "ca_1", tiktok: "ca_2", instagram: null });
  assert.throws(() => readSettings({ COMPOSIO_ACCOUNT_IDS: "myspace=1" }), { kind: "invalid_input" });
});

test("a key comes from its variable, else from the file its _PATH names; a missing one is an auth_error", async () => {
  const credential = CREDENTIALS.composio;
  assert.equal(await readCredential({ COMPOSIO_API_KEY: " key-1 " }, credential), "key-1");
  await withFolder(async (folder) => {
    await writeFile(join(folder, "composio.key"), "key-from-file\n");
    assert.equal(await readCredential({ COMPOSIO_API_KEY_PATH: join(folder, "composio.key") }, credential), "key-from-file");
    await writeFile(join(folder, "two.key"), "one two");
    await assert.rejects(readCredential({ COMPOSIO_API_KEY_PATH: join(folder, "two.key") }, credential), { kind: "auth_error" });
    await assert.rejects(readCredential({ COMPOSIO_API_KEY_PATH: join(folder, "missing.key") }, credential), { kind: "setup_required" });
    await mkdir(join(folder, "dir.key"));
    await assert.rejects(readCredential({ COMPOSIO_API_KEY_PATH: join(folder, "dir.key") }, credential), { kind: "setup_required" });
  });
  await assert.rejects(readCredential({}, credential), (error) => error.kind === "auth_error" && /COMPOSIO_API_KEY_PATH/.test(error.message));
});

test("graphrt-settings.json names only variables the manifest allows, with the code's defaults", async () => {
  const { settings } = JSON.parse(await readFile(new URL("../graphrt-settings.json", import.meta.url), "utf8"));
  for (const setting of settings) assert.ok(ALL_VARIABLES.includes(setting.name), setting.name);
  const defaults = Object.fromEntries(settings.filter((setting) => "default" in setting).map((setting) => [setting.name, setting.default]));
  assert.deepEqual(defaults, { SHORT_VIDEO_PUBLISH_DRY_RUN: "1", SHORT_VIDEO_PUBLISHER: "direct", COMPOSIO_USER_ID: "default" });
  assert.equal(readSettings({}).publisher, "direct");
  assert.equal(readSettings({ SHORT_VIDEO_PUBLISH_DRY_RUN: "1" }).publishDryRun, readSettings({}).publishDryRun);
  assert.equal(readSettings({}).composio.userId, "default");
});

test("the ElevenLabs key has no file variant", async () => {
  await assert.rejects(readCredential({ ELEVENLABS_API_KEY_PATH: "/x" }, CREDENTIALS.elevenlabs), (error) => error.kind === "auth_error" && /set ELEVENLABS_API_KEY \(/.test(error.message));
});
