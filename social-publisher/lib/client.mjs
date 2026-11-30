/**
 * The client one operation call works with: settings, allowlisted file access and the direct publisher (built
 * lazily, so a dry run never touches the token folder).
 */
import { createFileAccess } from "./file-access.mjs";
import { createDirectPublisher } from "./social-publisher.mjs";
import { readSettings } from "./settings.mjs";

/**
 * Creates the client for one call.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - Test overrides `{fetchImpl, sleep, now, readFile, fileSystem, platform, fileAccessDependencies}` (object, optional)
 * @returns `{settings, fileAccess, publisher()}` (object)
 * @throws PluginError kind `invalid_input` - When the environment is invalid
 */
export function createSocialPublisherClient(environment, dependencies = {}) {
  const settings = readSettings(environment);
  return {
    settings,
    fileAccess: createFileAccess(settings.files, dependencies.fileAccessDependencies),
    publisher: () => createDirectPublisher({
      environment,
      fetchImpl: dependencies.fetchImpl,
      sleep: dependencies.sleep,
      now: dependencies.now,
      readFile: dependencies.readFile,
      fileSystem: dependencies.fileSystem,
      platform: dependencies.platform,
    }),
  };
}
