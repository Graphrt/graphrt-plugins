/**
 * Ends every session when the plugin process ends, so no device stays locked and no log stream or Appium server
 * outlives the plugin. graphrt ends a plugin by closing its stdin (the protocol loop then resolves) and may send signals.
 */
const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

/**
 * Creates an idempotent shutdown routine and installs signal handlers for it.
 *
 * @param options - `{closeAllClients, processObject, exit}`; the last two are test overrides (object)
 * @returns `shutdown(reason)` that closes everything and exits (function)
 */
export function installShutdownHandlers({ closeAllClients, processObject = process, exit = (exitCode) => process.exit(exitCode) }) {
  let shutdownPromise = null;
  const shutdown = (reason) => {
    shutdownPromise ??= (async () => {
      console.error(`[mobile-automation] shutting down (${reason})`);
      await closeAllClients().catch((closeError) => console.error(`[mobile-automation] closing the sessions failed: ${closeError.message}`));
      exit(0);
    })();
    return shutdownPromise;
  };
  for (const signalName of SHUTDOWN_SIGNALS) processObject.on(signalName, () => void shutdown(signalName));
  return shutdown;
}
