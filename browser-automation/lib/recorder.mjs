/**
 * The recorder: a VISIBLE Chromium in which a person does the task once, turned into a workflow.
 *
 * `start` opens the window on an allowlisted page and returns at once; the plugin keeps recording in its own process.
 * What it sees comes from one script in an isolated world (recorder-page-script.mjs) that reports only trusted
 * events; sensitive values are never read. `status` lists the steps so far; `stop` ends the recording and returns the
 * workflow (and writes it to BROWSER_AUTOMATION_RECORDINGS_DIR when that is set). The window runs behind the same
 * allowlist, egress proxy and page hardening as a session, so a recording never leaves the owner's domains.
 *
 * A saved login can be used (`profile`): its domains narrow the allowlist, as in a session. The recording never writes
 * cookies back to it. One recording exists at a time.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertUrlAllowed } from "./allowlist.mjs";
import { folderWriteFailure, invalidInput, limitReached, notFound, permissionDenied } from "./errors.mjs";
import { evaluateInIsolatedWorld } from "./page-reader.mjs";
import { detectChallengeInPage, SENSITIVE_PATTERN_SOURCE } from "./page-scripts.mjs";
import { parseSessionKey } from "./profile-crypto.mjs";
import { assertProfileName } from "./profile-store.mjs";
import { RECORDER_PAGE_LIMITS, RECORDER_WORLD_NAME, recorderInPage } from "./recorder-page-script.mjs";
import { chooseTarget, KIND_RANK } from "./recorder-selectors.mjs";
import { buildRecording, linkRowTextToInputs, MAX_RECORDED_STEPS, publicStepUrl } from "./recorder-steps.mjs";
import { emitWorkflow, slugifyName } from "./recorder-yaml.mjs";
import { buildSession, classifyNavigationError, loadProfile, takeSessionViolation } from "./session-manager.mjs";
import { locatorFor, normalizeTarget } from "./target.mjs";
import { parseNavigableUrl, shortenUrl } from "./url-policy.mjs";
import { validateKey } from "../operations/interact.mjs";

export const MAX_RECORDING_MINUTES = 30;
export const RECORDING_PAGE_TIMEOUT_MS = 30000;
export const MAX_NAME_CHARS = 60;
const MAX_MESSAGE_CHARS = 200000;
const MAX_MESSAGES_PER_SECOND = 100;
const MAX_FINISHED = 5;
const MAX_WARNINGS = 50;
// A navigation that follows a recorded action within this time is taken to be its consequence.
const CAUSE_WINDOW_MS = 4000;
// The page reports a click and the browser reports the navigation it causes over two paths that do not keep their order: a
// navigation that arrives first, with no action before it, is still the click's when that click is recorded this soon after.
const LATE_CAUSE_MS = 300;
const VERIFY_TIMEOUT_MS = 1500;
const MAX_VERIFY_ROUNDS = 6;
const BROWSER_UI_TRANSITIONS = new Set(["typed", "auto_bookmark", "generated", "keyword", "keyword_generated", "start_page"]);
const EVENT_KINDS = new Set(["click", "type", "press", "select", "login_form", "frame_activity", "unsupported"]);

/**
 * Creates the recorder.
 *
 * @param dependencies - What buildSession needs, plus `profileStore`, `log`, `timers` and `now` (object)
 * @returns `{start(request), status(id), stop(id, options), closeAll()}` (object)
 */
export function createRecorder(dependencies) {
  const { settings, hostGuard, log, timers = globalThis, now = () => new Date() } = dependencies;
  const maxSteps = dependencies.recorderLimits?.maxSteps ?? MAX_RECORDED_STEPS;
  const maxMinutes = dependencies.recorderLimits?.maxMinutes ?? MAX_RECORDING_MINUTES;
  let active = null;
  const finished = new Map();

  const addWarning = (recording, text) => {
    if (recording.warnings.length >= MAX_WARNINGS || recording.warnings.includes(text)) return;
    recording.warnings.push(text);
  };

  const finish = async (recording, reason) => {
    if (recording.finishPromise) return recording.finishPromise;
    recording.finishPromise = (async () => {
      recording.state = "stopped";
      recording.stopReason = reason;
      timers.clearTimeout(recording.limitTimer);
      if (active === recording) active = null;
      await closeRecordingWindow(recording);
      finished.set(recording.id, recording);
      if (finished.size > MAX_FINISHED) finished.delete(finished.keys().next().value);
      // Only now can a waiting `status` or `stop` find the recording and collect it.
      recording.markEnded();
    })();
    return recording.finishPromise;
  };

  // Waits until the recording ends by itself (window closed, a limit) or `waitMs` has passed; it never ends the recording.
  const waitForEnd = async (recording, waitMs, signal) => {
    if (waitMs <= 0 || recording.state === "stopped") return;
    let timer;
    let onAbort;
    const timedOut = new Promise((resolve) => {
      timer = timers.setTimeout(resolve, waitMs);
      onAbort = resolve;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([recording.ended, timedOut]);
    } finally {
      timers.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const record = (recording, operation, details = {}) =>
    log.record({ op: operation, session: recording.id, profile: recording.profileName, url: safeUrl(recording), target: details.target ?? null, result: details.result ?? "ok", durationMs: details.durationMs ?? 0, textLength: details.textLength });

  const drainViolations = (recording) => {
    const { session } = recording;
    for (let guard = 0; guard < 10; guard += 1) {
      const violation = takeSessionViolation(session);
      if (!violation) return;
      if (violation.kind === "rate_limited") {
        addWarning(recording, "The site answered 429 Too Many Requests; the recording was stopped.");
        void finish(recording, "rate limited by the site (429)");
        return;
      }
      addWarning(recording, violation.kind === "popup" ? "A new window was closed: browser-automation works in one window." : `A navigation to ${shortenUrl(violation.url)} was refused: ${violation.reason ?? "not allowed"}.`);
    }
  };

  // The plugin's own locators double-check a candidate while the page is still the one the person acted on. Only "several
  // elements" counts against it: "none" is what a click that is already loading the next page looks like, so it proves nothing.
  const verifiesAs = async (recording, target, arrival) => {
    try {
      const normalized = normalizeTarget(target, { label: "target", allowRef: false });
      const { page } = recording.session;
      const unchanged = () => recording.navigationCounter === arrival.counter && page.url() === arrival.url;
      if (normalized.within) {
        const scopeCount = await withDeadline(locatorFor(page, normalized.within).count(), VERIFY_TIMEOUT_MS);
        if (scopeCount > 1 && unchanged()) return false;
        if (scopeCount !== 1) return true;
      }
      const scope = normalized.within ? locatorFor(page, normalized.within) : page;
      const count = await withDeadline(locatorFor(scope, normalized).count(), VERIFY_TIMEOUT_MS);
      return !(count > 1 && unchanged());
    } catch {
      return true;
    }
  };

  // The in-page counts decide first; here the same candidate is checked with the plugin's own locators while the page is
  // still the one the person acted on. A candidate that Playwright finds in zero or several places is dropped.
  const chooseVerifiedTarget = async (recording, element, arrival) => {
    for (let round = 0; round < MAX_VERIFY_ROUNDS; round += 1) {
      const choice = chooseTarget(element);
      if (choice === null) return null;
      if (await verifiesAs(recording, choice.primary, arrival)) return choice;
      dropCandidate(element, choice.primary);
    }
    return null;
  };

  const handleMessage = async (recording, raw, arrival) => {
    // Paused: what the person does is not looked at at all, so nothing of it can reach a step or a warning.
    if (recording.state !== "recording") return;
    const message = parseMessage(raw, recording.nonce);
    if (message === null) return;
    if (!rateAllowed(recording)) return addWarning(recording, "The page produced a burst of events; some were skipped.");
    const at = Date.now();
    switch (message.kind) {
      case "frame_activity":
        return addWarning(recording, "Actions inside an iframe are not recorded; use a `frame` target by hand for them.");
      case "unsupported":
        return addWarning(recording, `${message.what} is not supported by browser-automation and was not recorded.`);
      case "login_form":
        recording.lastLoginAt = at;
        recording.events.push({ kind: "login_form" });
        return undefined;
      default:
        return handleAction(recording, message, at, arrival);
    }
  };

  const handleAction = async (recording, message, at, arrival) => {
    if (recording.stepEvents >= maxSteps) return;
    const element = message.el ? sanitizeElement(message.el) : null;
    if (message.kind === "press") {
      let key;
      try {
        key = validateKey(message.key);
      } catch {
        return addWarning(recording, `The key ${JSON.stringify(String(message.key).slice(0, 20))} cannot be replayed and was not recorded.`);
      }
      if (message.sensitive_target) return addWarning(recording, "A key pressed in a sensitive field was not recorded.");
      const choice = element ? await chooseVerifiedTarget(recording, element, arrival) : null;
      if (element && choice === null) return addWarning(recording, "A key press on an element that could not be identified was skipped.");
      return pushEvent(recording, { kind: "press", key, choice, field: element ? fieldKey(message, element) : undefined, at });
    }
    if (element === null) return undefined;
    const choice = await chooseVerifiedTarget(recording, element, arrival);
    if (choice === null) return addWarning(recording, `An action on a ${element.tag || "page element"} could not be tied to a stable target and was skipped.`);
    const field = fieldKey(message, element);
    if (message.kind === "click") return pushEvent(recording, { kind: "click", choice, at });
    if (message.kind === "select") {
      const event = { kind: "select", choice, field, at };
      if (typeof message.option === "string") event.option = message.option.slice(0, 200);
      else event.checked = message.checked === true;
      return pushEvent(recording, event);
    }
    // type
    const sensitive = message.sensitive === true || element.sensitive;
    if (!sensitive && (typeof message.value !== "string" || message.value.length > RECORDER_PAGE_LIMITS.maxTypedChars)) {
      return addWarning(recording, "Text longer than 5000 characters was not recorded.");
    }
    return pushEvent(recording, { kind: "type", choice, field, label: element.name, value: sensitive ? null : message.value, sensitive, submit: message.submit === true, at });
  };

  const pushEvent = (recording, event) => {
    recording.events.push(event);
    recording.stepEvents += 1;
    recording.lastActionAt = event.at;
    if (recording.unexplainedNavigationAt !== null && event.at - recording.unexplainedNavigationAt <= LATE_CAUSE_MS) recording.events.push({ kind: "navigated" });
    recording.unexplainedNavigationAt = null;
    record(recording, `record_${event.kind}`, { target: event.choice?.kind ?? null, textLength: typeof event.value === "string" ? event.value.length : undefined });
    if (recording.stepEvents >= maxSteps) {
      addWarning(recording, `The recording reached ${maxSteps} steps and was stopped.`);
      void finish(recording, `step limit of ${maxSteps} reached`);
    }
    return undefined;
  };

  // Top-level navigations: a click's consequence needs no step, one made by hand (address bar, back, forward) is a new `open`.
  const handleNavigation = async (recording) => {
    drainViolations(recording);
    if (recording.state === "stopped") return;
    let history = await recording.cdp.send("Page.getNavigationHistory").catch(() => null);
    // A history that cannot be read while the page is changing is asked once more; a navigation is never dropped without a trace.
    if (!history?.entries?.[history.currentIndex]) {
      await new Promise((resolve) => timers.setTimeout(resolve, 100));
      history = await recording.cdp.send("Page.getNavigationHistory").catch(() => null);
    }
    const entry = history?.entries?.[history.currentIndex];
    if (!entry) return addWarning(recording, "A page change could not be read, so a wait for it may be missing from the workflow.");
    const wasSeen = recording.seenEntries.has(entry.id);
    // The same history entry again is the page changing its own address (replaceState, a scroll-spy hash), not a back or forward.
    const sameEntry = recording.currentEntryId === entry.id;
    recording.currentEntryId = entry.id;
    recording.seenEntries.add(entry.id);
    // While paused the page is followed (so a later back button is still recognised) but nothing becomes a step.
    if (recording.state === "paused") return;
    if (recording.expectInitialNavigation) {
      recording.expectInitialNavigation = false;
      return;
    }
    const at = Date.now();
    if (entry.transitionType === "reload" || sameEntry) return;
    if (wasSeen || BROWSER_UI_TRANSITIONS.has(entry.transitionType)) {
      recording.events.push({ kind: "open", url: entry.url, reason: wasSeen ? "back_forward" : "typed" });
      recording.stepEvents += 1;
      recording.lastActionAt = at;
      record(recording, "record_open", { target: wasSeen ? "back_forward" : "typed" });
    } else if (at - recording.lastActionAt <= CAUSE_WINDOW_MS && at - recording.lastLoginAt > CAUSE_WINDOW_MS) {
      recording.events.push({ kind: "navigated" });
    } else if (at - recording.lastLoginAt > CAUSE_WINDOW_MS) {
      recording.unexplainedNavigationAt = at;
    }
    const challenge = await evaluateInIsolatedWorld(recording.session.page, detectChallengeInPage, undefined, { timeoutMs: 3000 }).catch(() => null);
    if (challenge?.detected) addWarning(recording, `${challenge.reason}: a replay stops there with \`challenge_detected\`. Solve it by hand with a saved login, or do not automate this site.`);
  };

  const enqueue = (recording, task) => {
    recording.queue = recording.queue.then(task).catch((failure) => {
      console.error(`[browser-automation] recorder event failed: ${String(failure?.message ?? failure).split("\n")[0]}`);
    });
  };

  const wireRecording = async (recording) => {
    const { session } = recording;
    const cdp = await session.context.newCDPSession(session.page);
    recording.cdp = cdp;
    const isolated = new Set();
    let mainFrameId = null;
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      if (context.name !== RECORDER_WORLD_NAME) return;
      isolated.add(context.id);
      if (context.auxData?.frameId === mainFrameId) recording.mainContextId = context.id;
    });
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
      isolated.delete(executionContextId);
      if (recording.mainContextId === executionContextId) recording.mainContextId = null;
    });
    cdp.on("Runtime.executionContextsCleared", () => {
      isolated.clear();
      recording.mainContextId = null;
    });
    cdp.on("Runtime.bindingCalled", (event) => {
      // Only the recorder's own isolated world may call the binding, and only with this recording's nonce.
      if (event.name !== recording.binding || !isolated.has(event.executionContextId) || String(event.payload).length > MAX_MESSAGE_CHARS) return;
      const arrival = { counter: recording.navigationCounter, url: safeUrl(recording) };
      enqueue(recording, () => handleMessage(recording, event.payload, arrival));
    });
    // The counter moves the moment the event arrives, ahead of the queued handler, so a check can tell the page changed.
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId !== undefined) return;
      recording.navigationCounter += 1;
      enqueue(recording, () => handleNavigation(recording));
    });
    cdp.on("Page.navigatedWithinDocument", () => {
      recording.navigationCounter += 1;
      enqueue(recording, () => handleNavigation(recording));
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    mainFrameId = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
    const history = await cdp.send("Page.getNavigationHistory");
    for (const entry of history.entries) recording.seenEntries.add(entry.id);
    await cdp.send("Runtime.addBinding", { name: recording.binding, executionContextName: RECORDER_WORLD_NAME });
    const argument = { binding: recording.binding, flushName: recording.flushName, nonce: recording.nonce, sensitivePattern: SENSITIVE_PATTERN_SOURCE, limits: RECORDER_PAGE_LIMITS };
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${recorderInPage.toString()})(${JSON.stringify(argument)})`, worldName: RECORDER_WORLD_NAME, runImmediately: true });
    session.page.on("close", () => void finish(recording, "the window was closed"));
    session.context.on("close", () => void finish(recording, "the window was closed"));
  };

  // Ask the page to report the field that is still being typed in, and let the events it sends be handled.
  const flushPending = async (recording) => {
    if (recording.mainContextId === null || !recording.cdp) return;
    const call = `window[${JSON.stringify(recording.flushName)}] && window[${JSON.stringify(recording.flushName)}]()`;
    await withDeadline(recording.cdp.send("Runtime.evaluate", { expression: call, contextId: recording.mainContextId }), 2000).catch(() => {});
    await recording.queue;
  };

  const describeState = (recording) => ({
    recording: recording.id,
    state: recording.state,
    step_count: buildResult(recording).nodes.filter((node) => node.n !== undefined).length,
  });

  const buildResult = (recording, { sensitiveSteps = new Set() } = {}) => {
    const built = linkRowTextToInputs(buildRecording(recording.events, { profile: recording.profileName, sensitiveSteps }));
    return { ...built, warnings: [...recording.warnings, ...built.warnings].slice(0, MAX_WARNINGS * 2) };
  };

  return {
    /**
     * Opens the recording window.
     *
     * @param request - `{name, url, profile, signal}` (object)
     * @returns `{recording, name, state, url, profile, ...}` (Promise<object>)
     * @throws PluginError - `permission_denied` (domain), `invalid_input`, `limit_reached` (a recording is open), `setup_required`, `browser_error`
     */
    async start(request) {
      const startedAt = Date.now();
      const name = String(request.name ?? "").trim();
      if (name === "" || name.length > MAX_NAME_CHARS) throw invalidInput(`\`name\` must be 1 to ${MAX_NAME_CHARS} characters`);
      const target = parseNavigableUrl(request.url);
      assertUrlAllowed(settings.allowlist, target.href);
      const profileName = request.profile === undefined || request.profile === "" ? null : assertProfileName(request.profile);
      if (profileName !== null) parseSessionKey(settings.sessionKey);
      if (active) throw limitReached(`A recording is already open ("${active.name}"); stop it with record_stop first`);
      const recording = createRecording({ name, target, profileName });
      active = recording;
      let profile = null;
      try {
        await hostGuard.assertPublicHost(target.hostname, { signal: request.signal });
        profile = profileName === null ? null : await loadProfile(dependencies, profileName, target);
        // robots.txt is a crawler rule: it applies to an anonymous recording, not to a person's own logged-in one.
        if (dependencies.robotsChecker && !profile) await dependencies.robotsChecker.assertAllowed(target.href, { signal: request.signal });
        recording.session = await buildSession(dependencies, { profile, mode: "record" });
        recording.profile = profile;
        await wireRecording(recording);
      } catch (setupError) {
        active = null;
        await closeRecordingWindow(recording);
        await profile?.release().catch(() => {});
        throw setupError;
      }
      recording.limitTimer = timers.setTimeout(() => void finish(recording, `the ${maxMinutes} minute recording limit was reached`), maxMinutes * 60000);
      recording.limitTimer.unref?.();
      recording.events.push({ kind: "open", url: target.href, reason: "start" });
      recording.expectInitialNavigation = true;
      record(recording, "record_start", { durationMs: Date.now() - startedAt });
      try {
        await recording.session.page.goto(target.href, { waitUntil: "load", timeout: RECORDING_PAGE_TIMEOUT_MS });
      } catch (navigationError) {
        const refusal = takeSessionViolation(recording.session);
        await finish(recording, "the first page could not be opened");
        finished.delete(recording.id);
        if (refusal) throw permissionDenied(`The page led to ${shortenUrl(refusal.url)}, which is refused: ${refusal.reason}`);
        throw classifyNavigationError(navigationError, target.href, recording.session);
      }
      drainViolations(recording);
      return {
        recording: recording.id,
        name: slugifyName(name),
        state: recording.state,
        url: publicStepUrl(target.href).url,
        ...(profileName ? { profile: profileName } : {}),
        max_minutes: maxMinutes,
        max_steps: maxSteps,
      };
    },
    /**
     * The steps recorded so far. Values of sensitive fields are never known; others show their length and first three characters.
     *
     * @param id - Recording id (string)
     * @param options - `{waitMs, signal}`: wait up to `waitMs` for the recording to end by itself before answering (object, optional)
     * @returns `{recording, state, steps, ...}` (Promise<object>)
     */
    async status(id, { waitMs = 0, signal } = {}) {
      const recording = find(id);
      await waitForEnd(recording, waitMs, signal);
      await recording.queue;
      if (recording.state !== "stopped") drainViolations(recording);
      const built = buildResult(recording);
      return {
        recording: recording.id,
        state: recording.state,
        ...(recording.stopReason ? { stop_reason: recording.stopReason } : {}),
        started_at: new Date(recording.startedAt).toISOString(),
        elapsed_seconds: Math.round((Date.now() - recording.startedAt) / 1000),
        step_count: built.nodes.filter((node) => node.n !== undefined).length,
        steps: built.nodes.filter((node) => node.n !== undefined).map((node) => ({ n: node.n, op: node.op, description: node.description })),
        inputs: built.variables.map((variable) => ({ name: variable.variable, label: variable.label, sensitive: variable.sensitive })),
        warnings: built.warnings,
      };
    },
    /**
     * Pauses a recording: what the person does until `resume` is not recorded. The field being typed in is taken as it
     * stands first, so a half-typed value lands on this side of the pause. Pausing a paused recording changes nothing.
     *
     * @param id - Recording id (string)
     * @returns `{recording, state, step_count}` (Promise<object>)
     * @throws PluginError - `not_found` (unknown recording) or `invalid_input` (it already ended)
     */
    async pause(id) {
      const recording = find(id);
      if (recording.state === "stopped") throw invalidInput(`The recording has ended (${recording.stopReason}); collect it with record_stop`);
      if (recording.state === "recording") {
        await flushPending(recording);
        drainViolations(recording);
        if (recording.state === "stopped") throw invalidInput(`The recording has ended (${recording.stopReason}); collect it with record_stop`);
        recording.state = "paused";
        recording.pausedUrl = safeUrl(recording);
        record(recording, "record_pause");
      }
      return describeState(recording);
    },
    /**
     * Resumes a paused recording. When the page is no longer the one the recording was paused on, the next steps belong
     * to a new `open` of that page (the steps between were not recorded), and a warning says so.
     *
     * @param id - Recording id (string)
     * @returns `{recording, state, step_count}` (Promise<object>)
     * @throws PluginError - `not_found` (unknown recording) or `invalid_input` (it already ended)
     */
    async resume(id) {
      const recording = find(id);
      if (recording.state === "stopped") throw invalidInput(`The recording has ended (${recording.stopReason}); collect it with record_stop`);
      if (recording.state === "paused") {
        // A field still being typed in since the pause is taken (and dropped) now, so its text cannot come out after the resume.
        await flushPending(recording);
        const url = safeUrl(recording);
        if (url !== null && url !== recording.pausedUrl) {
          recording.events.push({ kind: "open", url, reason: "resumed" });
          recording.stepEvents += 1;
          addWarning(recording, "The recording was resumed on a different page than it was paused on: the workflow opens that page itself at this point. If it needs a login, use a saved login (`login`).");
        }
        recording.pausedUrl = null;
        recording.lastActionAt = 0;
        recording.state = "recording";
        record(recording, "record_resume");
      }
      return describeState(recording);
    },
    /**
     * Ends the recording and returns the workflow.
     *
     * @param id - Recording id (string)
     * @param options - `{sensitiveSteps, waitMs, signal}`: step numbers (as `status` shows them) of typing steps to treat as sensitive (Set<number>); how long to wait for the person to close the window before ending the recording here (number)
     * @returns `{recording, workflow, ...}` (Promise<object>)
     * @throws PluginError kind `not_found` - Unknown recording, or its workflow was already collected
     */
    async stop(id, { sensitiveSteps = new Set(), waitMs = 0, signal } = {}) {
      const startedAt = Date.now();
      const recording = find(id);
      await waitForEnd(recording, waitMs, signal);
      if (recording.state !== "stopped") {
        // A paused recording is not flushed: what was typed since the pause is not part of it.
        if (recording.state === "recording") await flushPending(recording);
        drainViolations(recording);
        await finish(recording, "stopped by record_stop");
      } else await recording.finishPromise;
      await recording.queue;
      const built = buildResult(recording, { sensitiveSteps });
      const notTyping = [...sensitiveSteps].filter((number) => !built.nodes.some((node) => node.n === number && node.op === "type"));
      if (notTyping.length > 0) built.warnings.push(`sensitive_steps ${notTyping.join(", ")} are not typing steps and were ignored.`);
      const slug = slugifyName(recording.name);
      const hosts = [...new Set(built.nodes.filter((node) => node.op === "open").map((node) => new URL(node.url).hostname))];
      const workflow = emitWorkflow(built, { name: slug, profile: recording.profileName, recordedOn: now().toISOString().slice(0, 10), hosts });
      // A recording that cannot be saved to the folder is still handed back: losing it would cost the person the whole task.
      const file = settings.recordingsDirectory
        ? await writeRecordingFile(settings.recordingsDirectory, slug, workflow, now()).catch((saveError) => {
            built.warnings.push(`${saveError.message} The workflow is in this result, not in a file.`);
            return null;
          })
        : null;
      finished.delete(recording.id);
      record(recording, "record_stop", { durationMs: Date.now() - startedAt });
      return {
        recording: recording.id,
        name: slug,
        state: "stopped",
        stop_reason: recording.stopReason,
        step_count: built.nodes.filter((node) => node.n !== undefined).length,
        workflow,
        inputs: built.variables.map((variable) => ({ name: variable.variable, label: variable.label, sensitive: variable.sensitive, has_default: !variable.sensitive })),
        warnings: built.warnings,
        file,
      };
    },
    /** Plugin shutdown: a recording still open is ended and, when a recordings folder is set, written there. */
    async closeAll() {
      const recording = active;
      if (!recording) return;
      await flushPending(recording);
      await finish(recording, "was closed because the plugin stopped");
      await recording.queue;
      if (settings.recordingsDirectory) {
        const built = buildResult(recording);
        const slug = slugifyName(recording.name);
        const hosts = [...new Set(built.nodes.filter((node) => node.op === "open").map((node) => new URL(node.url).hostname))];
        await writeRecordingFile(settings.recordingsDirectory, slug, emitWorkflow(built, { name: slug, profile: recording.profileName, recordedOn: now().toISOString().slice(0, 10), hosts }), now()).catch((saveError) => console.error(`[browser-automation] ${saveError.message}`));
      }
    },
  };

  function find(id) {
    const key = String(id ?? "");
    const recording = (active?.id === key ? active : null) ?? finished.get(key);
    if (recording) return recording;
    throw notFound("That recording does not exist (unknown id, already collected with record_stop, or the plugin restarted).");
  }
}

function createRecording({ name, target, profileName }) {
  const id = randomBytes(16).toString("hex");
  let markEnded;
  const ended = new Promise((resolve) => {
    markEnded = resolve;
  });
  return {
    id,
    ended,
    markEnded,
    name,
    startUrl: target.href,
    profileName,
    profile: null,
    session: null,
    cdp: null,
    state: "recording",
    stopReason: null,
    startedAt: Date.now(),
    pausedUrl: null,
    events: [],
    warnings: [],
    stepEvents: 0,
    queue: Promise.resolve(),
    binding: `__grt_rec_${randomBytes(8).toString("hex")}`,
    flushName: `__grt_flush_${randomBytes(8).toString("hex")}`,
    nonce: randomBytes(16).toString("hex"),
    mainContextId: null,
    navigationCounter: 0,
    seenEntries: new Set(),
    currentEntryId: null,
    expectInitialNavigation: false,
    lastActionAt: 0,
    unexplainedNavigationAt: null,
    lastLoginAt: -CAUSE_WINDOW_MS * 2,
    limitTimer: null,
    finishPromise: null,
    recentMessages: [],
  };
}

async function closeRecordingWindow(recording) {
  recording.cdp?.detach().catch(() => {});
  await recording.session?.closeContext().catch(() => {});
  await recording.session?.proxy.close().catch(() => {});
  // The saved login is free only once its browser context is gone. Nothing is written back to it.
  await recording.profile?.release().catch(() => {});
  recording.profile = null;
}

function safeUrl(recording) {
  try {
    return recording.session?.page.url() ?? recording.startUrl;
  } catch {
    return null;
  }
}

function withDeadline(promise, timeoutMs) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function rateAllowed(recording) {
  const current = Date.now();
  recording.recentMessages = recording.recentMessages.filter((at) => current - at < 1000);
  if (recording.recentMessages.length >= MAX_MESSAGES_PER_SECOND) return false;
  recording.recentMessages.push(current);
  return true;
}

function parseMessage(raw, nonce) {
  let message;
  try {
    message = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (typeof message !== "object" || message === null || message.v !== 1 || message.nonce !== nonce || !EVENT_KINDS.has(message.kind)) return null;
  if (message.kind === "unsupported") return { kind: "unsupported", what: String(message.what ?? "an action").slice(0, 60) };
  return message;
}

function fieldKey(message, element) {
  return `${String(message.doc ?? "").slice(0, 20)}:${element.path}`;
}

// What the page sent is data: bounded in size and shape before anything looks at it.
function sanitizeElement(raw) {
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  const candidates = (list) =>
    (Array.isArray(list) ? list.slice(0, 24) : [])
      .filter((candidate) => candidate && typeof candidate === "object" && candidate.kind in KIND_RANK && candidate.target && typeof candidate.target === "object")
      .map((candidate) => ({ kind: candidate.kind, target: JSON.parse(JSON.stringify(candidate.target)), matches: Number.isInteger(candidate.matches) ? candidate.matches : -1, same: candidate.same === true }));
  const container = raw.container && typeof raw.container === "object" ? raw.container : null;
  return {
    tag: text(raw.tag, 20),
    role: text(raw.role, 30),
    name: text(raw.name, 200),
    input_type: raw.input_type === null ? null : text(raw.input_type, 20),
    sensitive: raw.sensitive === true,
    path: text(raw.path, 1000),
    candidates: candidates(raw.candidates),
    container: container
      ? { role: text(container.role, 20), has_text: text(container.has_text, 100), matches: Number.isInteger(container.matches) ? container.matches : -1, candidates: candidates(container.candidates) }
      : null,
  };
}

function dropCandidate(element, target) {
  const { within, ...bare } = target;
  const same = (candidate) => JSON.stringify(candidate.target) === JSON.stringify(bare);
  element.candidates = element.candidates.filter((candidate) => !same(candidate));
  if (element.container) element.container.candidates = element.container.candidates.filter((candidate) => !same(candidate));
}

async function writeRecordingFile(directory, slug, workflow, date) {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => {});
    const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const path = join(directory, `${slug}-${stamp}-${randomBytes(3).toString("hex")}.yaml`);
    await writeFile(path, workflow, { flag: "wx", mode: 0o600 });
    return path;
  } catch (writeError) {
    throw folderWriteFailure("save the workflow", directory, writeError, "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR");
  }
}
