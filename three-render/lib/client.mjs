/**
 * The client one operation call works with: settings, allowlisted file access, the template store and the program
 * runner. Dependencies are injectable so tests run without a renderer.
 */
import { createFileAccess } from "./file-access.mjs";
import { createProcessRunner } from "./process-runner.mjs";
import { readSettings } from "./settings.mjs";
import { createTemplateStore } from "./templates.mjs";
import { startVirtualDisplay } from "./virtual-display.mjs";

/**
 * @param environment - Environment variables (object)
 * @param dependencies - `{runProcess, startDisplay, fileAccessDependencies, platform}` overrides for tests (object, optional)
 * @returns `{settings, fileAccess, templates, runProcess, startDisplay, platform}` (object)
 * @throws PluginError kind `invalid_input` - When the environment is invalid
 */
export function createThreeRenderClient(environment, dependencies = {}) {
  const settings = readSettings(environment);
  return {
    settings,
    fileAccess: createFileAccess(settings.files, dependencies.fileAccessDependencies),
    templates: createTemplateStore(settings),
    runProcess: dependencies.runProcess ?? createProcessRunner(),
    startDisplay: dependencies.startDisplay ?? startVirtualDisplay,
    platform: dependencies.platform ?? process.platform,
  };
}
