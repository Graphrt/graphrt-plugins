/**
 * The per-process client the operations work with: settings, the session manager, the Appium client, the device
 * locks and the environment check. The shared runner asks for a client on every call, so it is cached per distinct
 * settings for the life of the process.
 */
import { createAppiumClient } from "./appium-client.mjs";
import { appiumDriversCommand, appiumServerCommand, appiumVersionCommand, adbDevicesCommand, assertAllowedCommand, simctlListCommand } from "./commands.mjs";
import { parseAdbDevices, parseSimctlDevices } from "./devices.mjs";
import { createDeviceLocks } from "./device-lock.mjs";
import { operationFailed, permissionDenied, setupRequired } from "./errors.mjs";
import { createProcessRunner } from "./process-runner.mjs";
import { createSessionManager } from "./session-manager.mjs";
import { ENV, resolveSettings } from "./settings.mjs";

const APPIUM_START_WAIT_MS = 60000;
const APPIUM_POLL_MS = 500;

/**
 * Creates a cached client factory with injectable side effects.
 *
 * @param dependencies - Overrides for tests: `{spawn, fetchImpl, timers, now, nowMs, sleep, isProcessAlive, platform}` (object, optional)
 * @returns `{createClient({environment}), closeAllClients()}` (object)
 */
export function createClientFactory(dependencies = {}) {
  const clientsBySettings = new Map();
  return {
    createClient({ environment }) {
      const settings = resolveSettings(environment);
      const settingsKey = JSON.stringify(settings);
      if (!clientsBySettings.has(settingsKey)) clientsBySettings.set(settingsKey, buildClient(settings, dependencies));
      return clientsBySettings.get(settingsKey);
    },
    /** Ends every session, stops an Appium server this process started and frees every device lock (plugin shutdown). */
    async closeAllClients() {
      await Promise.all([...clientsBySettings.values()].map((client) => client.shutdown()));
    },
  };
}

function buildClient(settings, dependencies) {
  const runner = createProcessRunner(settings.executables, { spawn: dependencies.spawn });
  const appium = createAppiumClient({ baseUrl: settings.appiumUrl, fetchImpl: dependencies.fetchImpl });
  const locks = createDeviceLocks({ directory: settings.stateDirectory, staleMs: (settings.maxSessionMinutes + 2) * 60000, now: dependencies.nowMs, isProcessAlive: dependencies.isProcessAlive, sleep: dependencies.sleep });
  const server = { stream: null };

  const run = async (command, options) => {
    assertAllowedCommand(command);
    return runner.run(command.program, command.args, options);
  };

  async function isAppiumReady() {
    try {
      const status = await appium.status();
      return status?.ready !== false;
    } catch {
      return false;
    }
  }

  /** Makes sure an Appium server answers; starts one only when the owner turned on MOBILE_AUTOMATION_APPIUM_AUTOSTART. */
  async function ensureAppium() {
    if (await isAppiumReady()) return;
    if (!settings.appiumAutostart) {
      throw setupRequired(`No Appium server answers at ${settings.appiumUrl}. Start one (\`appium\`), or set ${ENV.appiumAutostart}=1 so the plugin starts a local one`);
    }
    const port = Number(new URL(settings.appiumUrl).port || 4723);
    if (!server.stream?.isRunning()) {
      const command = appiumServerCommand(port);
      assertAllowedCommand(command);
      let failure = null;
      server.stream = runner.stream(command.program, command.args, { onLine: () => {}, onExit: (exitCode, signalCode, stderrTail) => { failure = stderrTail || `exit ${exitCode ?? signalCode}`; } });
      const deadline = Date.now() + APPIUM_START_WAIT_MS;
      while (Date.now() < deadline) {
        if (failure !== null) throw operationFailed(`The Appium server stopped while starting: ${String(failure).slice(0, 300)}`);
        if (await isAppiumReady()) return;
        await (dependencies.sleep ?? defaultSleep)(APPIUM_POLL_MS);
      }
      server.stream.stop();
      throw operationFailed(`The Appium server did not answer within ${APPIUM_START_WAIT_MS / 1000} s`);
    }
    throw operationFailed("The Appium server started by this plugin does not answer");
  }

  const sessions = createSessionManager({ settings, runner, appium, locks, ensureAppium, timers: dependencies.timers, now: dependencies.now });

  /** What is installed and attached, for `session_status`. A missing program is reported, never an error. */
  async function checkEnvironment(signal) {
    const probe = async (command, parse) => {
      try {
        const done = await run(command, { timeoutMs: 20000, signal });
        if (done.exitCode !== 0) return { available: true, ok: false, message: done.stderr.slice(0, 200) };
        return { available: true, ok: true, ...parse(done.stdout) };
      } catch (probeError) {
        if (probeError.kind === "cancelled") throw probeError;
        return { available: false, ok: false, message: probeError.message.slice(0, 300) };
      }
    };
    const [adb, appiumVersion, appiumDrivers, simctl] = await Promise.all([
      probe(adbDevicesCommand(), (stdout) => ({ devices: parseAdbDevices(stdout) })),
      probe(appiumVersionCommand(), (stdout) => ({ version: stdout.trim().slice(0, 40) })),
      probe(appiumDriversCommand(), (stdout) => ({ drivers: safeDriverNames(stdout) })),
      (dependencies.platform ?? process.platform) === "darwin"
        ? probe(simctlListCommand(), (stdout) => ({ simulators: parseSimctlDevices(stdout).filter((simulator) => simulator.state === "Booted") }))
        : Promise.resolve({ available: false, ok: false, message: "iOS needs macOS with Xcode (xcrun simctl); this machine is not a Mac" }),
    ]);
    return { adb, appium: { server_url: settings.appiumUrl, server_ready: await isAppiumReady(), autostart: settings.appiumAutostart, ...appiumVersion, drivers: appiumDrivers.drivers ?? [], drivers_message: appiumDrivers.message ?? null }, xcrun: simctl };
  }

  return {
    settings,
    runner,
    sessions,
    appium,
    locks,
    checkEnvironment,
    /** Refuses an agent tool that acts on the app unless the owner opted in. */
    requireOptIn(variableName, what) {
      if (!settings.toolAllowInput) throw permissionDenied(`${what} is off by default. The owner turns it on by setting ${variableName}=1; workflow nodes are not affected`);
    },
    async shutdown() {
      await sessions.closeAll();
      server.stream?.stop();
    },
  };
}

function safeDriverNames(stdout) {
  try {
    return Object.keys(JSON.parse(stdout) ?? {}).slice(0, 20);
  } catch {
    return [];
  }
}

function defaultSleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
