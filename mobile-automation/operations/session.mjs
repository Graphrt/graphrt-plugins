/**
 * open, close and session_status: the life of a session on one device.
 */
import { SESSION_PROPERTY } from "./common.mjs";

const EVENT_SOURCES = {
  android: "adb logcat, tags FA and FA-SVC (Firebase Analytics debug logging)",
  ios: "xcrun simctl spawn <udid> log stream, Firebase Analytics debug messages (experimental)",
};

const openOperation = {
  name: "open",
  title: "Open mobile session",
  description:
    "Start a QA session for one app on one Android emulator/device or iOS simulator and return its `session` id. The app must be listed in MOBILE_AUTOMATION_ALLOWED_APPS (nothing is allowed until the owner lists apps). The device is locked to this session: one device runs one job at a time, so a second `open` on it fails with `device_busy` (or waits with `lock_wait_seconds`). Optionally installs a build from the owner's MOBILE_AUTOMATION_APP_DIRS (`build`: .apk on Android; .app/.ipa/.zip on an iOS simulator, installed by Appium), switches Firebase Analytics debug logging on (Android: adb setprop debug.firebase.analytics.app plus the FA and FA-SVC log tags; iOS: the launch arguments -FIRAnalyticsDebugEnabled and -FIRDebugEnabled) and starts capturing events from that moment (read them with `capture_events`). `feature_flags` and `test_account` reach the app as launch arguments (Android intent extras, which needs `activity`; iOS process arguments `-name value`), and `test_account` values should come from workflow secrets: they are never logged or returned. The Appium server (UiAutomator2 / XCUITest) must be running, or MOBILE_AUTOMATION_APPIUM_AUTOSTART=1 lets the plugin start a local one. iOS needs macOS with Xcode and is experimental. The session ends on `close`, when idle, after its time or action limit, or when the plugin stops, and then the device is free again.",
  parameters: {
    type: "object",
    properties: {
      platform: { type: "string", enum: ["android", "ios"], description: "`android` (Appium UiAutomator2 + adb) or `ios` (Appium XCUITest + xcrun simctl, simulators on macOS only, experimental)" },
      app_id: { type: "string", description: "Android package name or iOS bundle id, e.g. com.example.shop; must be in MOBILE_AUTOMATION_ALLOWED_APPS" },
      device: { type: "string", description: "Android: adb serial (emulator-5554, 192.168.1.20:5555); may be left out when exactly one device is attached. iOS: the UDID of a simulator (required)" },
      build: { type: "string", description: "Build to install first: a path inside MOBILE_AUTOMATION_APP_DIRS (relative paths start in the first folder). Android .apk is installed with adb install -r -t; iOS .app/.ipa/.zip is installed by Appium" },
      activity: { type: "string", description: "Android only: the activity that starts the app (.MainActivity or a full class name). Needed for `feature_flags` and `test_account`; without it the app is started with `mobile: activateApp`" },
      firebase_debug: { type: "boolean", default: true, description: "Turn Firebase Analytics debug logging on for the app (and capture it). Set false for an app that does not use Firebase" },
      feature_flags: { type: "object", description: "Launch flags for the app, name to boolean, number or short text (letters, digits and . _ : @ / + = , -). Android: intent extras --es name value (needs `activity`); iOS: process arguments -name value" },
      test_account: { type: "object", description: "{username, password} of a test account, passed to the app as the launch arguments test_username and test_password. Use workflow secrets; the values are masked everywhere. Letters, digits and . _ @ : / + = , % ^ * ! # - only" },
      lock_wait_seconds: { type: "integer", minimum: 0, maximum: 600, default: 0, description: "When the device is in use by another job: wait up to this many seconds for it (a queue), then fail with `device_busy`. 0 fails at once" },
    },
    required: ["platform", "app_id"],
  },
  run: async ({ client, args, signal }) => {
    const session = await client.sessions.open(args, { signal });
    return {
      data: {
        session: session.id,
        platform: session.platform,
        device: session.device,
        app_id: session.appId,
        firebase_debug: session.firebaseDebug,
        event_source: EVENT_SOURCES[session.platform],
        cursor: String(session.events.head()),
        ...(session.platform === "ios" ? { experimental: "iOS support is experimental: it was built for macOS but is tested only with log fixtures and a fake Appium" } : {}),
      },
    };
  },
};

const closeOperation = {
  name: "close",
  title: "Close mobile session",
  description:
    "End a session: stops its Appium session and event capture and frees the device for the next job. `stop_app` also force-stops the app. Closing a session that has already ended is not an error. Returns how many actions and events the session had.",
  parameters: {
    type: "object",
    properties: {
      session: SESSION_PROPERTY,
      stop_app: { type: "boolean", default: false, description: "Also stop the app (adb am force-stop / simctl terminate) so the next run starts cold" },
    },
    required: ["session"],
  },
  run: async ({ client, args }) => {
    const found = client.sessions.list().some((entry) => entry.session === args.session);
    if (!found) return { data: { session: args.session, closed: false, already_ended: true } };
    if (args.stop_app === true) await client.sessions.run(args.session, "close", (session) => client.sessions.stopApp(session)).catch(() => {});
    const summary = await client.sessions.close(args.session, "closed");
    return { data: { closed: summary !== null, ...summary } };
  },
};

const sessionStatusOperation = {
  name: "session_status",
  title: "Session status",
  description:
    "Read-only. With `session`: its state (device, app, actions so far, events seen, whether the event stream still runs, its last actions). Without it: every open session, which device locks are held, and the settings that matter (allowed apps, limits). With `check_environment: true` it also asks adb, Appium and xcrun what is installed and attached (adb devices, Appium version and drivers, booted iOS simulators on a Mac): the quick way to find out why `open` fails. A missing program is reported, not an error.",
  parameters: {
    type: "object",
    properties: {
      session: { ...SESSION_PROPERTY, description: "Session id from `open`; leave out to list all sessions" },
      check_environment: { type: "boolean", default: false, description: "Also check adb, Appium and xcrun (starts those programs briefly)" },
    },
  },
  run: async ({ client, args, signal }) => {
    const { settings } = client;
    const data = {};
    if (args.session !== undefined) {
      const session = client.sessions.get(args.session);
      data.session = client.sessions.describe(session);
    } else {
      data.sessions = client.sessions.list();
      data.limits = { max_sessions: settings.maxSessions, max_session_minutes: settings.maxSessionMinutes, session_idle_seconds: settings.sessionIdleSeconds, max_actions: settings.maxActions };
      data.allowed_apps = settings.allowedApps;
      data.allowed_devices = settings.allowedDevices;
      data.build_folders_set = settings.appDirectories.length > 0;
    }
    if (args.check_environment === true) data.environment = await client.checkEnvironment(signal);
    return { data };
  },
};

export const sessionOperations = [openOperation, closeOperation, sessionStatusOperation];
