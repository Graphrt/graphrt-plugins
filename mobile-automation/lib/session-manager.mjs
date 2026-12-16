/**
 * Sessions: one per device. `open` takes the device lock, prepares the device (install, Firebase debug switches),
 * starts the log stream that fills the event buffer and starts the Appium session; `close` undoes it in reverse.
 * A session ends by itself when idle, after its time or action limit, when its Appium session dies, or when the
 * plugin stops, and then frees its device lock.
 */
import { randomBytes } from "node:crypto";
import { adbDevicesCommand, adbForceStopCommand, adbInstallCommand, adbLogcatClearCommand, adbLogcatStreamCommand, adbSetPropertyCommand, assertAllowedCommand, simctlListCommand, simctlLogStreamCommand, simctlTerminateCommand } from "./commands.mjs";
import { parseAdbDevices, parseSimctlDevices, pickAndroidDevice, pickSimulator, resolveBuildPath } from "./devices.mjs";
import { createEventBuffer } from "./event-buffer.mjs";
import { deviceUnavailable, invalidInput, operationFailed, permissionDenied, sessionExpired, throwIfCancelled } from "./errors.mjs";
import { parseAndroidLogLine, parseIosLogLine } from "./firebase-log-parser.mjs";
import { buildCapabilities, validateActivity } from "./locators.mjs";
import { validateAppId, validateDevice, validateFeatureFlags, validatePlatform, validateTestAccount } from "./validation.mjs";

const SESSION_ID_PATTERN = /^ma_[0-9a-f]{16}$/;
const RECENT_ACTIONS_KEPT = 20;
const PROGRAM_TIMEOUT_MS = 60000;
const INSTALL_TIMEOUT_MS = 300000;

/**
 * Creates the session manager.
 *
 * @param dependencies - `{settings, runner, appium, locks, ensureAppium, timers, now}` (object)
 * @returns `{open, get, run, close, closeAll, list, checkEnvironment}` (object)
 */
export function createSessionManager({ settings, runner, appium, locks, ensureAppium = async () => {}, timers = { setTimeout, clearTimeout }, now = () => new Date() }) {
  const sessions = new Map();
  let opening = 0;

  async function execute(command, options = {}) {
    assertAllowedCommand(command);
    return runner.run(command.program, command.args, options);
  }

  async function open(args, options = {}) {
    // Counted while it opens, so parallel opens cannot together pass the session limit.
    opening += 1;
    try {
      return await openSession(args, options);
    } finally {
      opening -= 1;
    }
  }

  async function openSession(args, { signal } = {}) {
    const platform = validatePlatform(args.platform);
    const appId = validateAppId(args.app_id);
    if (!settings.allowedApps.includes(appId)) {
      throw permissionDenied(`App ${appId} is not allowed. Nothing is allowed until the owner lists apps in MOBILE_AUTOMATION_ALLOWED_APPS (comma separated)`);
    }
    if (sessions.size + opening > settings.maxSessions) throw permissionDenied(`${sessions.size + opening - 1} sessions are open (MOBILE_AUTOMATION_MAX_SESSIONS): close one first`);
    const flags = validateFeatureFlags(args.feature_flags);
    const account = args.test_account === undefined ? null : validateTestAccount(args.test_account);
    const activity = args.activity === undefined ? undefined : validateActivity(args.activity);
    const firebaseDebug = args.firebase_debug !== false;
    // Everything that can be refused is refused before the device is touched.
    buildCapabilities({ platform, device: "probe", appId, activity, firebaseDebug, flags, account });
    const buildPath = args.build === undefined ? undefined : await resolveBuildPath(args.build, platform, settings.appDirectories);
    throwIfCancelled(signal, "open");

    const device = await resolveDevice(platform, args.device, signal);
    if (settings.allowedDevices.length > 0 && !settings.allowedDevices.includes(device)) {
      throw permissionDenied(`Device ${device} is not in MOBILE_AUTOMATION_ALLOWED_DEVICES`);
    }
    const sessionId = `ma_${randomBytes(8).toString("hex")}`;
    const lock = await locks.acquire({ platform, device, session: sessionId, waitMs: (args.lock_wait_seconds ?? 0) * 1000, signal });
    const session = { id: sessionId, platform, device, appId, lock, appiumSessionId: null, stream: null, streamEnded: null, events: createEventBuffer({ now }), openedAt: now(), lastUsedAt: now(), actions: 0, recent: [], firebaseDebug, timers: {}, isClosing: false };
    try {
      await prepareDevice(session, { buildPath, signal });
      startLogStream(session);
      await ensureAppium();
      const { capabilities, activateAfterStart } = buildCapabilities({ platform, device, appId, activity, buildPath: platform === "ios" ? buildPath : undefined, firebaseDebug, flags, account });
      const created = await appium.createSession(capabilities, { signal });
      session.appiumSessionId = created?.sessionId ?? null;
      if (typeof session.appiumSessionId !== "string") throw operationFailed("Appium did not return a session id");
      if (activateAfterStart) await appium.executeScript(session.appiumSessionId, "mobile: activateApp", { appId }, { signal });
    } catch (openError) {
      await teardown(session);
      throw scrubSecrets(openError, account);
    }
    sessions.set(sessionId, session);
    armTimers(session);
    return session;
  }

  async function resolveDevice(platform, requested, signal) {
    if (platform === "android") {
      if (requested !== undefined) validateDevice("android", requested);
      const listed = await execute(adbDevicesCommand(), { timeoutMs: 15000, signal });
      if (listed.exitCode !== 0) throw deviceUnavailable(`adb devices failed: ${listed.stderr.slice(0, 200)}`);
      return pickAndroidDevice(parseAdbDevices(listed.stdout), requested);
    }
    if (requested === undefined) throw invalidInput("`device` is required for iOS: the UDID of a simulator (xcrun simctl list devices)");
    validateDevice("ios", requested);
    const listed = await execute(simctlListCommand(), { timeoutMs: 15000, signal });
    if (listed.exitCode !== 0) throw deviceUnavailable(`xcrun simctl failed: ${listed.stderr.slice(0, 200)}`);
    return pickSimulator(parseSimctlDevices(listed.stdout), requested).udid;
  }

  async function prepareDevice(session, { buildPath, signal }) {
    if (session.platform !== "android") return;
    if (buildPath) {
      const installed = await execute(adbInstallCommand(session.device, buildPath), { timeoutMs: INSTALL_TIMEOUT_MS, signal });
      if (installed.exitCode !== 0 || /Failure/i.test(installed.stdout)) throw operationFailed(`adb install failed: ${(installed.stdout + installed.stderr).trim().slice(0, 300)}`);
    }
    if (session.firebaseDebug) {
      // `debug.firebase.analytics.app` turns on debug mode for the app; the log tags make FA and FA-SVC print at verbose level.
      for (const [name, value] of [["debug.firebase.analytics.app", session.appId], ["log.tag.FA", "VERBOSE"], ["log.tag.FA-SVC", "VERBOSE"]]) {
        const done = await execute(adbSetPropertyCommand(session.device, name, value), { timeoutMs: PROGRAM_TIMEOUT_MS, signal });
        if (done.exitCode !== 0) throw operationFailed(`adb setprop ${name} failed: ${done.stderr.slice(0, 200)}`);
      }
    }
    await execute(adbLogcatClearCommand(session.device), { timeoutMs: PROGRAM_TIMEOUT_MS, signal });
  }

  function startLogStream(session) {
    const command = session.platform === "android" ? adbLogcatStreamCommand(session.device) : simctlLogStreamCommand(session.device);
    assertAllowedCommand(command);
    const parse = session.platform === "android" ? parseAndroidLogLine : parseIosLogLine;
    session.stream = runner.stream(command.program, command.args, {
      onLine: (line) => {
        const parsed = parse(line);
        if (parsed) session.events.add(parsed);
      },
      onExit: (exitCode, signalCode, stderrTail) => {
        if (!session.isClosing) session.streamEnded = { exit_code: exitCode, signal: signalCode, message: String(stderrTail ?? "").slice(0, 300) };
      },
    });
  }

  // The idle timer starts again with every action; the time limit starts once, when the session opens.
  function armTimers(session) {
    if (session.timers.idle) timers.clearTimeout(session.timers.idle);
    session.timers.idle = timers.setTimeout(() => void close(session.id, "idle"), settings.sessionIdleSeconds * 1000);
    session.timers.idle.unref?.();
    if (!session.timers.limit) {
      session.timers.limit = timers.setTimeout(() => void close(session.id, "time limit"), settings.maxSessionMinutes * 60000);
      session.timers.limit.unref?.();
    }
  }

  function clearTimers(session) {
    if (session.timers.idle) timers.clearTimeout(session.timers.idle);
    if (session.timers.limit) timers.clearTimeout(session.timers.limit);
    session.timers = {};
  }

  async function teardown(session) {
    session.isClosing = true;
    clearTimers(session);
    session.stream?.stop();
    if (session.appiumSessionId) await appium.deleteSession(session.appiumSessionId).catch(() => {});
    await session.lock.release();
  }

  async function close(sessionId, reason = "closed") {
    const session = sessions.get(sessionId);
    if (!session) return null;
    sessions.delete(sessionId);
    const summary = describe(session, reason);
    await teardown(session);
    return summary;
  }

  function get(sessionId) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) throw invalidInput("`session` must be the id `open` returned (ma_ and 16 hex digits)");
    const session = sessions.get(sessionId);
    if (!session) throw sessionExpired(`Session ${sessionId} is not open: it was closed, ended by its time, idle or action limit, or the plugin restarted. Open a new one`);
    return session;
  }

  /**
   * Runs one action on a session: counts it, keeps the device lock alive, and ends the session when Appium dropped it.
   *
   * @param sessionId - Id from `open` (string)
   * @param action - Operation name for the recent list (string)
   * @param work - `async (session) => result` (function)
   * @returns Whatever `work` returns (Promise)
   */
  async function run(sessionId, action, work) {
    const session = get(sessionId);
    if (session.actions >= settings.maxActions) {
      await close(sessionId, "action limit");
      throw sessionExpired(`Session ${sessionId} reached its action limit (MOBILE_AUTOMATION_MAX_ACTIONS=${settings.maxActions}) and was closed`);
    }
    session.actions += 1;
    session.lastUsedAt = now();
    session.recent.push({ action, at: session.lastUsedAt.toISOString() });
    if (session.recent.length > RECENT_ACTIONS_KEPT) session.recent.shift();
    armTimers(session);
    await session.lock.touch();
    try {
      return await work(session);
    } catch (workError) {
      if (workError?.kind === "session_expired") await close(sessionId, "ended by Appium");
      throw workError;
    }
  }

  function describe(session, endedBecause = null) {
    return {
      session: session.id,
      platform: session.platform,
      device: session.device,
      app_id: session.appId,
      firebase_debug: session.firebaseDebug,
      opened_at: session.openedAt.toISOString(),
      last_used_at: session.lastUsedAt.toISOString(),
      actions: session.actions,
      events_seen: session.events.head(),
      event_stream: session.streamEnded ? { running: false, ...session.streamEnded } : { running: session.stream?.isRunning() ?? false },
      recent_actions: [...session.recent],
      ...(endedBecause ? { ended_because: endedBecause } : {}),
    };
  }

  return {
    open,
    get,
    run,
    close,
    describe,
    list: () => [...sessions.values()].map((session) => describe(session)),
    async closeAll() {
      await Promise.all([...sessions.keys()].map((sessionId) => close(sessionId, "plugin stopped")));
    },
    /** Stops the app the session drives, best effort (used when a workflow wants a clean state before the next run). */
    async stopApp(session) {
      const command = session.platform === "android" ? adbForceStopCommand(session.device, session.appId) : simctlTerminateCommand(session.device, session.appId);
      await execute(command, { timeoutMs: 15000 }).catch(() => {});
    },
  };
}

function scrubSecrets(error, account) {
  if (!account || typeof error?.message !== "string") return error;
  for (const secret of [account.username, account.password]) {
    if (secret.length >= 3) error.message = error.message.split(secret).join("[hidden]");
  }
  return error;
}
