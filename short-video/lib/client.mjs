/**
 * The client one operation call works with: settings, the niche store, allowlisted file access, the process
 * runner, and lazily built API clients (a credential is read only when a call needs that service).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileAccess } from "./file-access.mjs";
import { sleepUnlessCancelled } from "./shared/sleep.mjs";
import { createProcessRunner } from "./process-runner.mjs";
import { createNicheStore } from "./niche.mjs";
import { createOpenAiClient } from "./openai.mjs";
import { createVoiceProvider } from "./voice.mjs";
import { CREDENTIALS, readCredential, readSettings } from "./settings.mjs";
import { createComposioPublisher } from "./publishers/composio.mjs";
import { createDirectPublisher } from "./social-publisher.mjs";

/**
 * Creates the client for one call.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - Test overrides: `{fetchImpl, runProcess, readFile, fileAccessDependencies, nicheStoreDependencies, now, sleep, tokenFileSystem, platform}` (object, optional)
 * @returns Client (object)
 * @throws PluginError kind `invalid_input` - When the environment is invalid
 */
export function createShortVideoClient(environment, dependencies = {}) {
  const settings = readSettings(environment);
  const fileAccess = createFileAccess(settings.files, dependencies.fileAccessDependencies);
  const credential = (name) => readCredential(environment, CREDENTIALS[name], { readFile: dependencies.readFile });
  const openai = async () => createOpenAiClient({ apiKey: await credential("openai"), fetchImpl: dependencies.fetchImpl });
  return {
    settings,
    fileAccess,
    niches: createNicheStore(settings.nichesDirectory, dependencies.nicheStoreDependencies),
    runProcess: dependencies.runProcess ?? createProcessRunner(),
    now: dependencies.now ?? Date.now,
    sleep: dependencies.sleep ?? defaultSleep,
    openai,
    voiceProvider: async (niche) => createVoiceProvider(niche, {
      openai: niche.voice.provider === "openai" ? await openai() : null,
      ttsModel: settings.ttsModel,
      elevenlabsKey: niche.voice.provider === "elevenlabs" ? await credential("elevenlabs") : null,
      fetchImpl: dependencies.fetchImpl,
    }),
    hasCredential: async (name) => {
      try {
        await credential(name);
        return true;
      } catch {
        return false;
      }
    },
    // The platforms' own APIs (default), or Composio when SHORT_VIDEO_PUBLISHER=composio.
    publisher: async () => (settings.publisher === "composio"
      ? createComposioPublisher({ apiKey: await credential("composio"), settings, fetchImpl: dependencies.fetchImpl, sleep: dependencies.sleep ?? defaultSleep })
      : createDirectPublisher({
        environment, fetchImpl: dependencies.fetchImpl, sleep: dependencies.sleep, now: dependencies.now, readFile: dependencies.readFile,
        fileSystem: dependencies.tokenFileSystem, platform: dependencies.platform,
      })),
    withScratchDirectory,
  };
}

/**
 * Runs `work` with a private temp directory that is removed afterwards.
 *
 * @param work - `async (directory) => result` (function)
 * @returns Promise of work's result
 */
async function withScratchDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), "graphrt-short-video-"));
  try {
    return await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function defaultSleep(milliseconds, signal) {
  return sleepUnlessCancelled(milliseconds, signal, "Waiting was cancelled");
}
