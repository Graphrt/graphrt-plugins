/**
 * three-render plugin definition: 3D animation with three.js, rendered headless and without a GPU.
 *
 *   list_templates   the scene templates (JSON files) with their parameters, colours and defaults
 *   render_scene     a template + parameters + duration, fps, size and colours in, a video out: mp4, or webm / mov
 *                    with an alpha channel so it can be laid over another video (short-video's 9:16 clips)
 *   render_preview   one frame as a PNG, to check a scene before a full render
 *
 * A scene is a template file (templates/*.json, or THREE_RENDER_TEMPLATES_DIR) plus a few parameters; nothing a
 * template or a request contains is ever run as code. Each frame is drawn at its own time, so a render is
 * deterministic. The drawing is done by headless-gl (WebGL 1, so three.js r162) on software OpenGL (Mesa) in a worker
 * process; on Linux the plugin starts a private Xvfb for it. No network, no credentials, no paid call.
 */
import { createThreeRenderClient } from "./lib/client.mjs";
import { ALL_VARIABLES, CALL_TIMEOUT_MS } from "./lib/settings.mjs";
import { sceneOperations } from "./operations/scenes.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - `{runProcess, startDisplay, fileAccessDependencies}` overrides (object, optional)
 * @returns Plugin definition (object)
 */
export function createPluginDefinition(dependencies = {}) {
  return {
    name: "three-render",
    version: "0.2.2-experimental.1",
    description: "3D animation templates (3D text, product spin, logo reveal) rendered with three.js to mp4, or transparent webm, mov or PNG sequence, on the CPU, locally",
    extraEnv: ALL_VARIABLES,
    localOnly: true,
    noCredentials: true,
    limits: { timeout_ms: CALL_TIMEOUT_MS, max_concurrency: 2 },
    createClient: ({ environment }) => createThreeRenderClient(environment, dependencies),
    operations: sceneOperations,
  };
}

// What each tool does besides answering (manifest `effects`).
export const pluginDefinition = withToolEffects(createPluginDefinition(), {
  read: ["list_templates"],
  write: ["render_scene", "render_preview"],
});
