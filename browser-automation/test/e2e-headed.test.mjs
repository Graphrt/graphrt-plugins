/**
 * A REAL visible Chromium window (headless: false) on a screen. Skipped unless BROWSER_AUTOMATION_E2E=1 and the machine
 * has a display; CI runs it under a virtual one:
 *   BROWSER_AUTOMATION_E2E=1 xvfb-run -a node --test test/e2e-headed.test.mjs
 *
 * The other end-to-end suites use a headless Chromium as the stand-in for every window a person watches, because a
 * plain CI machine has no screen. This file is the check that the window itself works: a recording window, a headed
 * session with highlight, and pause/resume, each in a window that is really headed. The "person" is the test script
 * driving the window's page with real mouse and keyboard input (trusted events). The Chromium it launches is the same
 * one the plugin would launch (same flags); only the handle is kept so the test can reach the window.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { parse } from "yaml";
import { CHROMIUM_ARGS } from "../lib/browser-host.mjs";
import { startFixtureSite } from "./fixtures/site.mjs";
import { createHarness } from "./harness.mjs";

const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const skip = process.env.BROWSER_AUTOMATION_E2E !== "1" ? "set BROWSER_AUTOMATION_E2E=1 to run" : hasDisplay ? false : "needs a display (run under xvfb-run)";
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

describe("real headed windows", { skip }, () => {
  let site;
  let windows;
  let harness;

  before(async () => {
    site = await startFixtureSite({ host: "127.0.0.1" });
  });
  after(async () => site?.close());
  beforeEach(async () => {
    site.reset();
    windows = [];
    const { chromium } = await import("playwright");
    harness = await createHarness({
      environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1", BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100", BROWSER_AUTOMATION_RESPECT_ROBOTS: "0" },
      dependencies: {
        launchHeadedBrowser: async () => {
          const browser = await chromium.launch({ headless: false, args: CHROMIUM_ARGS });
          windows.push(browser);
          return browser;
        },
      },
    });
  });
  afterEach(async () => {
    await harness.cleanup();
    for (const browser of windows) await browser.close().catch(() => {});
  });

  async function windowPage() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const page = windows.at(-1)?.contexts()[0]?.pages()[0];
      if (page) return page;
      await sleep(50);
    }
    throw new Error("no window opened");
  }

  test("a headed session with highlight does the work in a window and frames what it acts on", async () => {
    const { data } = await harness.runNode("open", { url: `${site.origin}/board`, headed: true, highlight: true });
    const page = await windowPage();
    assert.equal(await page.evaluate(() => navigator.userAgent.includes("HeadlessChrome")), false, "a real window, not the headless shell");
    await harness.runNode("wait_for", { session: data.session, text: "Review kontrak", timeout_seconds: 5 });
    const frames = [];
    const watcher = (async () => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        frames.push(await page.evaluate(() => document.querySelector("x-pw-glass") !== null).catch(() => false));
        await sleep(25);
      }
    })();
    await harness.runNode("type", { session: data.session, target: { label: "Cari tugas" }, text: "Laporan", submit: true });
    await harness.runNode("click", { session: data.session, target: { role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "Laporan Q4" } } });
    await watcher;
    assert.ok(frames.includes(true), "the field was framed in the real window");
    assert.deepEqual(site.state.completed, ["1042"], "and the click did its work");
    await harness.runNode("close", { session: data.session });
  });

  test("a recording window that is really headed records a flow, pauses and resumes", async () => {
    const { data: started } = await harness.runNode("record_start", { name: "Papan", url: `${site.origin}/board` });
    const page = await windowPage();
    await page.getByText("Review kontrak").waitFor();
    await page.getByLabel("Cari tugas").click({ delay: 40 });
    await page.getByLabel("Cari tugas").pressSequentially("Laporan", { delay: 15 });
    await harness.runNode("record_pause", { recording: started.recording });
    await page.getByLabel("Kirim notifikasi").click({ delay: 40 });
    await harness.runNode("record_resume", { recording: started.recording });
    await page.getByRole("row", { name: /Laporan Q4/ }).getByRole("button", { name: "Selesai" }).click({ delay: 60 });
    const { data } = await harness.runNode("record_stop", { recording: started.recording });
    const types = parse(data.workflow).graph.nodes.filter((node) => node.type?.startsWith("browser-automation.")).map((node) => node.type.replace("browser-automation.", ""));
    assert.deepEqual(types, ["open", "type", "click", "close"], "the pause left the notification check box out");
    assert.equal(site.state.completed.length, 1);
    assert.ok(site.state.posts.includes("notify:true"), "what was done while paused still happened on the site");
  });
});
