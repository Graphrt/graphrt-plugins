/**
 * The click recorder end to end: a REAL Chromium and the local fixture site. Skipped unless BROWSER_AUTOMATION_E2E=1:
 *   BROWSER_AUTOMATION_E2E=1 node --test test/e2e-recorder.test.mjs
 *
 * The recording window is a headless Chromium here (a CI machine has no screen); the "person" is a script that uses the
 * window's page the way a person would: real mouse and keyboard input (trusted events). A recorded workflow is then
 * replayed with a small in-process runner (graphrt itself cannot reach the loopback fixture: it is not a public host).
 * Passwords, codes and card numbers of the fixture are sentinels: the leak tests search everything the plugin produced.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { CHROMIUM_ARGS } from "../lib/browser-host.mjs";
import { FIXTURE_PASSWORD, FIXTURE_USER, startFixtureSite } from "./fixtures/site.mjs";
import { createHarness, rejection } from "./harness.mjs";

const isEnabled = process.env.BROWSER_AUTOMATION_E2E === "1";
const skip = isEnabled ? false : "set BROWSER_AUTOMATION_E2E=1 to run";
const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const goldenPath = fileURLToPath(new URL("./golden/e2e-board.yaml", import.meta.url));
const OTP_SENTINEL = "OTP-SENTINEL-481516";
const CARD_SENTINEL = "CARD-SENTINEL-2342";
const MARKED_SENTINEL = "MARKED-SENTINEL-7788";

describe("browser-automation recorder (real Chromium)", { skip }, () => {
  let site;
  let otherSite;
  let scratch;
  let recordingsDirectory;
  let auditFile;
  let harnesses;
  let windows;
  let collected;
  let logSources;

  before(async () => {
    otherSite = await startFixtureSite({ host: "127.0.0.2" });
    site = await startFixtureSite({ host: "127.0.0.1", otherOrigin: () => otherSite.origin });
  });
  after(async () => {
    await site?.close();
    await otherSite?.close();
  });
  beforeEach(async () => {
    site.reset();
    scratch = await mkdtemp(join(tmpdir(), "ba-e2e-recorder-"));
    recordingsDirectory = join(scratch, "recordings");
    auditFile = join(scratch, "audit.jsonl");
    harnesses = [];
    windows = [];
    collected = [];
    logSources = [];
  });
  afterEach(async () => {
    for (const harness of harnesses) await harness.cleanup();
    for (const browser of windows) await browser.close().catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  });

  async function launchVisibleStandIn() {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
    windows.push(browser);
    return browser;
  }

  // A fresh plugin process; everything it returns or fails with is collected for the leak searches.
  async function plugin(environment = {}, dependencies = {}) {
    const harness = await createHarness({
      environment: {
        BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1",
        BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100",
        BROWSER_AUTOMATION_RESPECT_ROBOTS: "0",
        BROWSER_AUTOMATION_RECORDINGS_DIR: recordingsDirectory,
        BROWSER_AUTOMATION_AUDIT_FILE: auditFile,
        ...environment,
      },
      dependencies: { launchHeadedBrowser: launchVisibleStandIn, now: () => new Date("2026-12-13T10:00:00Z"), ...dependencies },
    });
    harnesses.push(harness);
    logSources.push(harness.logLines);
    const record = async (promise) => {
      try {
        const result = await promise;
        collected.push(JSON.stringify(result));
        return result;
      } catch (failure) {
        collected.push(`${failure.kind}: ${failure.message}`);
        throw failure;
      }
    };
    return { ...harness, runNode: (name, args) => record(harness.runNode(name, args)), runTool: (name, args) => record(harness.runTool(name, args)) };
  }

  // The person's window.
  async function recordingWindow() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const page = windows.at(-1)?.contexts()[0]?.pages()[0];
      if (page) return page;
      await sleep(50);
    }
    throw new Error("no recording window opened");
  }
  const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  // Real key presses, one character at a time, like a person at a keyboard.
  async function typeLike(locator, text) {
    await locator.click({ delay: 40 });
    await locator.pressSequentially(text, { delay: 15 });
  }
  const clickLike = (locator, timeout) => locator.click({ delay: 60, ...(timeout ? { timeout } : {}) });
  // A closed drop-down changes with the arrow keys; Playwright's own selectOption would dispatch events a page could have faked.
  async function chooseLike(page, locator, presses) {
    await locator.focus();
    for (let count = 0; count < presses; count += 1) await page.keyboard.press("ArrowDown");
  }

  async function startRecording(local, path = "/board", extra = {}) {
    const { data } = await local.runNode("record_start", { name: "Tandai tugas selesai", url: `${site.origin}${path}`, ...extra });
    return { ...data, page: await recordingWindow() };
  }
  const normalise = (text) => text.replaceAll(site.origin, "http://127.0.0.1:PORT");

  // Replays a recorded workflow node by node, like graphrt would: templates from earlier outputs and the start inputs.
  async function replay(local, workflowText, { inputs = {}, rewrite = (text) => text } = {}) {
    const document = parse(workflowText);
    const outputs = new Map();
    const startNode = document.graph.nodes.find((node) => node.type === "start");
    const values = Object.fromEntries((startNode.variables ?? []).map((variable) => [variable.variable, variable.default]));
    Object.assign(values, inputs);
    const substitute = (value) => {
      if (typeof value === "string") {
        return value.replace(/\{\{#([a-z0-9_]+)\.(?:data\.)?([a-z0-9_]+)#\}\}/gi, (_, node, field) => String(node === "start" ? values[field] : outputs.get(node)?.[field]));
      }
      if (Array.isArray(value)) return value.map(substitute);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry)]));
      return value;
    };
    const results = [];
    for (const node of document.graph.nodes) {
      if (!node.type.startsWith("browser-automation.")) continue;
      const { id, type, ...args } = node;
      if (args.url) args.url = rewrite(args.url);
      const result = await local.runNode(type.replace("browser-automation.", ""), substitute(args));
      outputs.set(id, result.data);
      results.push({ id, type, data: result.data });
    }
    return results;
  }

  describe("a task dashboard", () => {
    test("records a dashboard flow into the workflow of the spec, which graphrt validates, and replays on variants A and B", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      assert.equal(recording.length, 32);
      await page.getByText("Review kontrak").waitFor();
      await typeLike(page.getByLabel("Cari tugas"), "Laporan Q4");
      await page.keyboard.press("Enter");
      await clickLike(page.getByRole("row", { name: /Laporan Q4/ }).getByRole("button", { name: "Selesai" }));
      await chooseLike(page, page.getByLabel("Status"), 2);
      await clickLike(page.getByLabel("Kirim notifikasi"));
      const status = (await local.runNode("record_status", { recording })).data;
      assert.equal(status.state, "recording");
      assert.deepEqual(status.steps.map((step) => step.op), ["open", "type", "click", "select", "select"]);
      assert.match(status.steps[1].description, /10 characters: "Lap…"/);
      assert.equal(status.steps[1].description.includes("Laporan Q4"), false, "only the first three characters of what was typed are shown while recording");
      assert.equal(JSON.stringify(status.inputs).includes("Laporan Q4"), false);
      const { data: stopped } = await local.runNode("record_stop", { recording });
      assert.equal(stopped.state, "stopped");
      assert.equal(stopped.name, "tandai-tugas-selesai");
      const text = normalise(stopped.workflow);
      if (process.env.UPDATE_GOLDEN === "1") await writeFile(goldenPath, text);
      assert.equal(text, await readFile(goldenPath, "utf8"));
      assert.equal((await stat(stopped.file)).mode & 0o777, 0o600);
      assert.equal(await readFile(stopped.file, "utf8"), stopped.workflow);
      assert.deepEqual(stopped.inputs, [{ name: "cari_tugas", label: "Cari tugas", sensitive: false, has_default: true }]);
      assert.equal(site.state.completed.length, 1, "recording did what the person did");

      const validation = spawnSync("graphrt", ["--version"], { encoding: "utf8" });
      if (!validation.error && validation.status === 0) {
        const file = join(scratch, "tandai-tugas-selesai.yaml");
        await writeFile(file, stopped.workflow);
        const result = spawnSync("graphrt", ["validate", file, "--plugins", pluginDirectory, "--format", "json"], { encoding: "utf8" });
        assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
      }

      for (const variant of ["", "?variant=b"]) {
        site.reset();
        const replayer = await plugin({ BROWSER_AUTOMATION_RECORDINGS_DIR: "" });
        const results = await replay(replayer, stopped.workflow, { rewrite: (url) => `${url}${variant}` });
        assert.deepEqual(results.filter((result) => result.data.used_fallback !== undefined).map((result) => [result.id, result.data.used_fallback]), [], "no fallback was needed");
        assert.deepEqual(site.state.completed, ["1042"], `variant ${variant || "A"}: the same task was completed`);
        assert.ok(site.state.posts.includes("status:done"));
        assert.ok(site.state.posts.includes("notify:true"));
      }
    });

    test("a site change that renames the button fails the replay with not_found and clicks nothing else", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await typeLike(page.getByLabel("Cari tugas"), "Laporan Q4");
      await clickLike(page.getByRole("row", { name: /Laporan Q4/ }).getByRole("button", { name: "Selesai" }));
      const { data: stopped } = await local.runNode("record_stop", { recording });
      site.reset();
      const replayer = await plugin({ BROWSER_AUTOMATION_RECORDINGS_DIR: "" });
      const failure = await rejection(replay(replayer, stopped.workflow, { rewrite: (url) => `${url}?variant=renamed` }));
      assert.equal(failure.kind, "not_found");
      assert.deepEqual(site.state.completed, []);
    });
  });

  describe("what the recorder refuses to be fooled by or to keep", () => {
    test("events a page makes up, its own clicks and a look for the recorder's binding record nothing", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local, "/forge");
      await sleep(700);
      assert.deepEqual(await page.evaluate(() => window.__seen), [], "the page cannot see anything of the recorder");
      assert.equal(await page.evaluate(() => window.__forged), true);
      await clickLike(page.getByRole("button", { name: "Asli" }));
      assert.match(await page.locator("#out").textContent(), /victim-clicked/, "the page's own clicks did happen; they were just not recorded");
      const { data } = await local.runNode("record_stop", { recording });
      const document = parse(data.workflow);
      const steps = document.graph.nodes.filter((node) => node.type?.startsWith("browser-automation.") && !["open", "close"].some((name) => node.type.endsWith(name)));
      assert.equal(steps.length, 1);
      assert.equal(steps[0].target.name, "Asli");
      assert.equal(data.workflow.includes("Korban"), false);
    });

    test("typed codes, card numbers and marked fields never reach the workflow, the logs, the audit file or any result", async () => {
      const local = await plugin();
      const first = await startRecording(local, "/otp");
      await typeLike(first.page.getByLabel("Kode verifikasi"), OTP_SENTINEL);
      await typeLike(first.page.getByLabel("Nomor kartu"), CARD_SENTINEL);
      await typeLike(first.page.getByLabel("Catatan"), "catatan-publik");
      await clickLike(first.page.getByRole("button", { name: "Kirim" }));
      await first.page.waitForURL("**/form-submit");
      const midway = (await local.runNode("record_status", { recording: first.recording })).data;
      assert.deepEqual(midway.inputs.map((input) => [input.name, input.sensitive]), [["kode_verifikasi", true], ["nomor_kartu", true], ["catatan", false]]);
      const { data: stopped } = await local.runNode("record_stop", { recording: first.recording });
      assert.deepEqual(stopped.inputs.map((input) => [input.name, input.sensitive, input.has_default]), [["kode_verifikasi", true, false], ["nomor_kartu", true, false], ["catatan", false, true]]);
      const document = parse(stopped.workflow);
      assert.deepEqual(document.graph.nodes[0].variables.filter((variable) => variable.type === "secret").map((variable) => variable.variable), ["kode_verifikasi", "nomor_kartu"]);
      assert.equal(document.graph.nodes.filter((node) => node.sensitive === true).length, 2);
      assert.match(stopped.workflow, /default: "catatan-publik"/, "an ordinary value is the input's default");

      // A second recording: an ordinary field the person decides afterwards is sensitive.
      const second = await startRecording(local, "/board");
      await second.page.getByText("Review kontrak").waitFor();
      await typeLike(second.page.getByLabel("Cari tugas"), MARKED_SENTINEL);
      await second.page.keyboard.press("Tab");
      const before = (await local.runNode("record_status", { recording: second.recording })).data;
      assert.equal(JSON.stringify(before).includes(MARKED_SENTINEL), false, "while recording only a preview is shown");
      const { data: marked } = await local.runNode("record_stop", { recording: second.recording, sensitive_steps: [2] });
      assert.deepEqual(marked.inputs, [{ name: "cari_tugas", label: "Cari tugas", sensitive: true, has_default: false }]);

      const everything = [...collected, ...logSources.flat(), await readFile(auditFile, "utf8"), ...(await filesUnder(scratch))];
      for (const sentinel of [OTP_SENTINEL, CARD_SENTINEL, MARKED_SENTINEL]) {
        assert.equal(everything.some((text) => text.includes(sentinel)), false, `${sentinel} appears nowhere the plugin writes or returns`);
      }
      assert.ok(everything.some((text) => text.includes("catatan-publik")), "the ordinary value is where it is meant to be");
      assert.ok(logSources.flat().some((line) => line.includes('"op":"record_type"') && line.includes('"text_length"')), "a typing step is logged by its length only");
    });

    test("a recordings folder that cannot be written does not lose the recording: the workflow comes back with a warning", async () => {
      const blocker = join(scratch, "not-a-folder");
      await writeFile(blocker, "x");
      const local = await plugin({ BROWSER_AUTOMATION_RECORDINGS_DIR: join(blocker, "inside") });
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await typeLike(page.getByLabel("Cari tugas"), "Laporan");
      const { data } = await local.runNode("record_stop", { recording });
      assert.equal(data.file, null);
      assert.match(data.workflow, /browser-automation\.type/);
      assert.ok(data.warnings.some((warning) => /Could not save the workflow in .*The workflow is in this result/.test(warning)), JSON.stringify(data.warnings));
    });

    test("a login form is left out: no user name, no password, a comment and a warning instead", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local, "/login");
      await typeLike(page.getByLabel("Nama pengguna"), FIXTURE_USER);
      await typeLike(page.getByLabel("Kata sandi"), FIXTURE_PASSWORD);
      await page.keyboard.press("Enter");
      await page.waitForURL("**/account");
      await typeLike(page.getByLabel("Catatan"), "sesudah login");
      const { data } = await local.runNode("record_stop", { recording });
      assert.match(data.workflow, /# login: pakai profil/);
      assert.ok(data.warnings.some((warning) => /login form was NOT recorded/.test(warning)));
      const document = parse(data.workflow);
      assert.deepEqual(document.graph.nodes.filter((node) => node.type?.startsWith("browser-automation.")).map((node) => node.type.replace("browser-automation.", "")), ["open", "type", "close"]);
      assert.equal(document.graph.nodes.some((node) => node.type === "browser-automation.type" && JSON.stringify(node).includes("Kata sandi")), false);
      assert.equal(document.graph.nodes.find((node) => node.type === "browser-automation.wait_for"), undefined, "a login's navigation needs no wait");
      const everything = [...collected, ...logSources.flat(), await readFile(auditFile, "utf8"), ...(await filesUnder(scratch))];
      for (const sentinel of [FIXTURE_PASSWORD, FIXTURE_USER]) assert.equal(everything.some((text) => text.includes(sentinel)), false, `${sentinel} was never recorded`);
    });

    test("a click the site would send to another host is recorded as a click and the refusal is a warning; a popup is closed and noted", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local, "/links");
      await clickLike(page.getByRole("link", { name: "Redirect keluar" }));
      await sleep(300);
      await clickLike(page.getByRole("link", { name: "Buka baru", exact: true }));
      await sleep(300);
      const { data } = await local.runNode("record_stop", { recording });
      assert.ok(data.warnings.some((warning) => /refused/.test(warning)), JSON.stringify(data.warnings));
      assert.ok(data.warnings.some((warning) => /new window was closed/.test(warning)));
      assert.equal(otherSite.state.hits.length, 0, "nothing reached the other host");
    });

    test("no recording without an allowlist, outside it, twice at once, or after it was collected", async () => {
      const closed = await plugin({ BROWSER_AUTOMATION_ALLOWED_DOMAINS: "" });
      assert.equal((await rejection(closed.runNode("record_start", { name: "x", url: `${site.origin}/board` }))).kind, "permission_denied");
      const local = await plugin();
      assert.equal((await rejection(local.runNode("record_start", { name: "x", url: `${otherSite.origin}/board` }))).kind, "permission_denied");
      const { recording } = await startRecording(local);
      assert.equal((await rejection(local.runNode("record_start", { name: "y", url: `${site.origin}/board` }))).kind, "limit_reached");
      await local.runNode("record_stop", { recording });
      assert.equal((await rejection(local.runNode("record_stop", { recording }))).kind, "not_found");
      assert.equal((await rejection(local.runNode("record_status", { recording }))).kind, "not_found");
      assert.deepEqual(await readdir(recordingsDirectory).then((names) => names.length), 1, "one file, 600, in a folder only the owner can open");
      assert.equal((await stat(recordingsDirectory)).mode & 0o777, 0o700);
    });
  });

  describe("pause and resume", () => {
    const PAUSED_SENTINEL = "PAUSED-SENTINEL-5150";

    test("what is done while paused is not recorded, not warned about and not logged; what comes after is", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await typeLike(page.getByLabel("Cari tugas"), "Laporan");
      const paused = (await local.runNode("record_pause", { recording })).data;
      assert.equal(paused.state, "paused");
      assert.equal(paused.step_count, 2, "the field typed before the pause is in");
      await typeLike(page.getByLabel("Cari tugas"), PAUSED_SENTINEL);
      await clickLike(page.getByRole("row", { name: /Laporan Q4/ }).getByRole("button", { name: "Selesai" }));
      await chooseLike(page, page.getByLabel("Status"), 2);
      const during = (await local.runNode("record_status", { recording })).data;
      assert.equal(during.state, "paused");
      assert.equal(during.step_count, 2, "nothing was added while paused");
      assert.deepEqual(during.warnings, []);
      assert.equal((await local.runNode("record_pause", { recording })).data.state, "paused", "pausing twice changes nothing");
      const resumed = (await local.runNode("record_resume", { recording })).data;
      assert.equal(resumed.state, "recording");
      assert.equal((await local.runNode("record_resume", { recording })).data.state, "recording", "resuming twice changes nothing");
      await clickLike(page.getByLabel("Kirim notifikasi"));
      const { data } = await local.runNode("record_stop", { recording });
      const nodes = parse(data.workflow).graph.nodes.filter((node) => node.type?.startsWith("browser-automation."));
      assert.deepEqual(nodes.map((node) => node.type.replace("browser-automation.", "")), ["open", "type", "select", "close"], "only the steps before the pause and after the resume");
      assert.equal(site.state.completed.length, 1, "what was done while paused really happened on the site");
      const everything = [...collected, ...logSources.flat(), await readFile(auditFile, "utf8"), ...(await filesUnder(scratch)), data.workflow];
      assert.equal(everything.some((text) => text.includes(PAUSED_SENTINEL)), false);
      assert.ok(logSources.flat().some((line) => line.includes('"op":"record_pause"')) && logSources.flat().some((line) => line.includes('"op":"record_resume"')));
    });

    test("a field typed in during the pause and still focused at the resume does not come out at the stop", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await local.runNode("record_pause", { recording });
      await typeLike(page.getByLabel("Cari tugas"), PAUSED_SENTINEL);
      await local.runNode("record_resume", { recording });
      const { data } = await local.runNode("record_stop", { recording });
      assert.equal(data.step_count, 1, "only the first page");
      const everything = [...collected, ...logSources.flat(), await readFile(auditFile, "utf8"), ...(await filesUnder(scratch)), data.workflow];
      assert.equal(everything.some((text) => text.includes(PAUSED_SENTINEL)), false);
    });

    test("resuming on another page than the one paused on opens that page in the workflow, with a warning", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await local.runNode("record_pause", { recording });
      await page.goto(`${site.origin}/dupes`);
      await local.runNode("record_resume", { recording });
      await clickLike(page.getByRole("button", { name: "Simpan" }));
      const { data } = await local.runNode("record_stop", { recording });
      const nodes = parse(data.workflow).graph.nodes.filter((node) => node.type?.startsWith("browser-automation."));
      const opens = nodes.filter((node) => node.type === "browser-automation.open");
      assert.equal(opens.length, 2);
      assert.match(opens[1].url, /\/dupes$/);
      assert.ok(data.warnings.some((warning) => /resumed on a different page/.test(warning)), JSON.stringify(data.warnings));
      assert.equal(nodes.some((node) => node.type === "browser-automation.click"), true);
    });

    test("a paused recording stops like any other, a finished one cannot be paused, and a field typed in during the pause is left out", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await local.runNode("record_pause", { recording });
      await typeLike(page.getByLabel("Cari tugas"), PAUSED_SENTINEL);
      const { data } = await local.runNode("record_stop", { recording });
      assert.equal(data.step_count, 1, "only the first page");
      assert.equal(data.workflow.includes(PAUSED_SENTINEL), false);
      const ended = await plugin();
      const second = await startRecording(ended);
      await ended.runNode("record_stop", { recording: second.recording });
      assert.equal((await rejection(ended.runNode("record_pause", { recording: second.recording }))).kind, "not_found", "a collected recording is gone");
      const third = await startRecording(ended, "/board", { name: "kedua" });
      await third.page.close();
      let state;
      for (let attempt = 0; attempt < 50 && state !== "stopped"; attempt += 1) {
        await sleep(100);
        state = (await ended.runNode("record_status", { recording: third.recording })).data.state;
      }
      assert.equal(state, "stopped");
      assert.equal((await rejection(ended.runNode("record_pause", { recording: third.recording }))).kind, "invalid_input");
      assert.equal((await rejection(ended.runNode("record_resume", { recording: third.recording }))).kind, "invalid_input");
    });

    test("a tool can neither pause nor resume: they are node only", async () => {
      const local = await plugin();
      for (const name of ["record_pause", "record_resume"]) {
        const error = await rejection(local.runTool(name, { recording: "x" }));
        assert.equal(error.kind, "invalid_input", name);
        assert.match(error.message, /Unknown operation/);
      }
    });
  });

  describe("the targets a recording writes", () => {
    test("a row is found by its text; a fallback stands in only for a target that matches nothing, and is reported", async () => {
      const local = await plugin();
      const { data: opened } = await local.runNode("open", { url: `${site.origin}/board` });
      const { session } = opened;
      await local.runNode("wait_for", { session, text: "Review kontrak", timeout_seconds: 5 });
      const done = { role: "button", name: "Selesai", exact: true };
      const direct = await local.runNode("click", { session, target: { ...done, within: { role: "row", has_text: "review KONTRAK" } }, fallbacks: [{ css: "#nothing" }] });
      assert.deepEqual(site.state.completed, ["1043"], "has_text matches case-insensitively, and only that row's button was clicked");
      assert.equal(direct.data.used_fallback, undefined, "the main target matched, so the fallback was not looked at");
      const viaFallback = await local.runNode("select", { session, target: { label: "Tidak ada" }, fallbacks: [{ label: "Status", exact: true }], option: "Terbuka", timeout_seconds: 1 });
      assert.equal(viaFallback.data.used_fallback, 1);
      const waited = await local.runNode("wait_for", { session, target: { text: "Tidak ada" }, fallbacks: [{ text: "Papan tugas", exact: true }], timeout_seconds: 1 });
      assert.equal(waited.data.used_fallback, 1);
      const missing = await rejection(local.runNode("click", { session, target: { css: "#nothing" }, fallbacks: [{ css: "#nothing-either" }], timeout_seconds: 1 }));
      assert.equal(missing.kind, "not_found");
      const { data: dupes } = await local.runNode("open", { url: `${site.origin}/dupes` });
      const ambiguous = await rejection(local.runNode("click", { session: dupes.session, target: { role: "button", name: "Hapus" }, fallbacks: [{ role: "button", name: "Simpan" }], timeout_seconds: 1 }));
      assert.equal(ambiguous.kind, "ambiguous_target", "several matches is a problem to see, not one to patch with a fallback");
      assert.equal((await rejection(local.runNode("click", { session, target: { css: "#nothing" }, fallbacks: [{ ref: "e1#abcdef" }] }))).kind, "invalid_input");
    });
  });

  describe("navigation, windows and limits", () => {
    test("a click that loads another page makes the next step wait for its element; a page typed by hand opens a new session", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local, "/wizard");
      await clickLike(page.getByRole("link", { name: "Lanjut" }));
      await page.getByRole("button", { name: "Konfirmasi" }).waitFor();
      await sleep(200);
      await clickLike(page.getByRole("button", { name: "Konfirmasi" }));
      await page.goto(`${site.origin}/board`);
      await page.getByText("Review kontrak").waitFor();
      await clickLike(page.getByLabel("Kirim notifikasi"));
      const { data } = await local.runNode("record_stop", { recording });
      const nodes = parse(data.workflow).graph.nodes.filter((node) => node.type?.startsWith("browser-automation."));
      assert.deepEqual(nodes.map((node) => node.type.replace("browser-automation.", "")), ["open", "click", "wait_for", "click", "close", "open", "select", "close"]);
      assert.deepEqual(nodes[2].target, nodes[3].target, "the wait is for the element the next step uses");
      assert.equal(nodes[2].state, "visible");
      assert.equal(nodes[6].session, "{{#open_2.data.session#}}");
      assert.equal(nodes[5].url.endsWith("/board"), true);
      // And it replays: the whole flow, including the second session.
      const replayer = await plugin({ BROWSER_AUTOMATION_RECORDINGS_DIR: "" });
      await replay(replayer, data.workflow);
    });

    test("a page that rewrites its own address (replaceState) is not recorded as a back or forward navigation", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local, "/spa");
      await sleep(800);
      await clickLike(page.getByRole("link", { name: "Lanjut" }));
      await page.waitForURL("**/wizard");
      await sleep(300);
      const { data } = await local.runNode("record_stop", { recording });
      const nodes = parse(data.workflow).graph.nodes.filter((node) => node.type?.startsWith("browser-automation."));
      assert.deepEqual(nodes.map((node) => node.type.replace("browser-automation.", "")), ["open", "click", "close"], "no extra open or close from the page's own address changes");
      assert.equal(data.warnings.some((warning) => warning.includes("back or forward")), false);
    });

    test("record_stop with wait_seconds waits for the person to close the window, then returns the workflow at once", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await clickLike(page.getByLabel("Kirim notifikasi"));
      const startedAt = Date.now();
      const stopping = local.runNode("record_stop", { recording, wait_seconds: 30 });
      await sleep(700);
      await page.close();
      const { data } = await stopping;
      assert.ok(Date.now() - startedAt < 15000, "it did not wait out the 30 seconds");
      assert.match(data.stop_reason, /window was closed/);
      assert.equal(data.step_count, 2, "the open and the choice");
      assert.ok(parse(data.workflow).graph.nodes.some((node) => node.type === "browser-automation.select"));
    });

    test("record_stop with wait_seconds ends a window that stays open when the time is up", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await clickLike(page.getByLabel("Kirim notifikasi"));
      const startedAt = Date.now();
      const { data } = await local.runNode("record_stop", { recording, wait_seconds: 1 });
      assert.ok(Date.now() - startedAt >= 900, "it waited for the window");
      assert.equal(data.stop_reason, "stopped by record_stop");
      assert.equal(data.step_count, 2);
    });

    test("record_status with wait_seconds returns as soon as the recording has ended, and does not end it by itself", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      const open = await local.runNode("record_status", { recording, wait_seconds: 1 });
      assert.equal(open.data.state, "recording", "the wait is not a stop");
      const waiting = local.runNode("record_status", { recording, wait_seconds: 30 });
      await sleep(500);
      await page.close();
      assert.equal((await waiting).data.state, "stopped");
      const { data } = await local.runNode("record_stop", { recording });
      assert.match(data.stop_reason, /window was closed/);
    });

    test("closing the window ends the recording; record_stop still returns what was recorded, once", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await clickLike(page.getByLabel("Kirim notifikasi"));
      await page.close();
      let status;
      for (let attempt = 0; attempt < 100 && status?.state !== "stopped"; attempt += 1) {
        await sleep(50);
        status = (await local.runNode("record_status", { recording })).data;
      }
      assert.equal(status.state, "stopped");
      assert.equal(status.stop_reason, "the window was closed");
      const { data } = await local.runNode("record_stop", { recording });
      assert.equal(data.step_count, 2);
      assert.equal(data.stop_reason, "the window was closed");
    });

    test("a recording ends at its step limit and says so", async () => {
      const local = await plugin({}, { recorderLimits: { maxSteps: 2, maxMinutes: 30 } });
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await clickLike(page.getByLabel("Kirim notifikasi"));
      await chooseLike(page, page.getByLabel("Status"), 1);
      await sleep(300);
      await clickLike(page.getByRole("heading", { name: "Papan tugas" }), 1000).catch(() => {});
      const { data } = await local.runNode("record_stop", { recording });
      assert.equal(data.step_count, 3, "open and the two steps that fit");
      assert.match(data.stop_reason, /step limit of 2/);
    });

    test("a recording ends at its time limit", async () => {
      const local = await plugin({}, { recorderLimits: { maxSteps: 500, maxMinutes: 0.01 } });
      const { recording } = await startRecording(local);
      let status;
      for (let attempt = 0; attempt < 100 && status?.state !== "stopped"; attempt += 1) {
        await sleep(100);
        status = (await local.runNode("record_status", { recording })).data;
      }
      assert.match(status.stop_reason, /recording limit/);
    });

    test("a fallback is used only when the main target finds nothing, and the result says so", async () => {
      const local = await plugin();
      const { recording, page } = await startRecording(local);
      await page.getByText("Review kontrak").waitFor();
      await typeLike(page.getByLabel("Cari tugas"), "Laporan");
      const { data } = await local.runNode("record_stop", { recording });
      const replayer = await plugin({ BROWSER_AUTOMATION_RECORDINGS_DIR: "" });
      const results = await replay(replayer, data.workflow, { rewrite: (url) => `${url}?variant=c` });
      assert.deepEqual(results.filter((result) => result.data.used_fallback !== undefined).map((result) => [result.id, result.data.used_fallback]), [["s2", 2]]);
    });
  });
});

async function filesUnder(directory) {
  const texts = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath ?? entry.path, entry.name);
    texts.push(path);
    if (entry.isFile()) texts.push(await readFile(path, "utf8").catch(() => ""));
  }
  return texts;
}
