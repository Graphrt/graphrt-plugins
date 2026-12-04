/**
 * Test helpers: temporary folders, an operation runner over the real definition with fake side effects, and the
 * switch that skips the tests which need the real renderer.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";

export const AS_NODE = { source: "node" };
export const AS_TOOL = { source: "tool" };
const PLUGIN_DIRECTORY = fileURLToPath(new URL("..", import.meta.url));
const exists = (program, versionFlag) => spawnSync(program, [versionFlag], { stdio: "ignore" }).error === undefined;
const HAS_RENDERER = process.platform === "linux" && exists("ffmpeg", "-version") && exists("Xvfb", "-version") && existsSync(join(PLUGIN_DIRECTORY, "node_modules/gl/build/Release/webgl.node"));
/**
 * Why the tests that draw with the real renderer are skipped, or false to run them. They need Linux, ffmpeg, Xvfb and
 * the `gl` addon; with THREE_RENDER_TESTS_REQUIRED=1 they always run, so a missing piece fails instead of skipping.
 */
export const SKIP_WITHOUT_RENDERER = HAS_RENDERER || process.env.THREE_RENDER_TESTS_REQUIRED === "1" ? false : "needs Linux with ffmpeg, Xvfb and the `gl` addon (npm ci)";

/**
 * A fake process runner: records each request; the "worker" writes bytes to the output path named in its job file.
 *
 * @param options - `{outputBytes, exitCode, stderr, stdout}` (object, optional)
 * @returns `{runProcess, requests, jobs}` (object)
 */
export function createFakeRunner({ outputBytes = 100, exitCode = 0, stderr = "", stdout = '{"frames":3,"total_ms":42}\n', missingFrames = 0 } = {}) {
  const requests = [];
  const jobs = [];
  const runProcess = async (request) => {
    requests.push(request);
    const job = JSON.parse(await readFile(request.args[1], "utf8"));
    jobs.push(job);
    if (exitCode === 0 && job.format === "png_sequence") {
      for (let frame = 1; frame <= job.times.length - missingFrames; frame += 1) await writeFile(job.outputPath.replace("%06d", String(frame).padStart(6, "0")), Buffer.alloc(outputBytes, 1));
    } else if (exitCode === 0) await writeFile(job.outputPath, Buffer.alloc(outputBytes, 1));
    return { exitCode, signalCode: null, stdout: Buffer.from(stdout), stdoutTruncated: false, stderr };
  };
  return { runProcess, requests, jobs };
}

/** A fake private display that records that it was started and stopped. */
export function createFakeDisplay({ display = ":77" } = {}) {
  const events = [];
  return { events, startDisplay: async (options) => { events.push(["start", options]); return { display, stop: async () => { events.push(["stop"]); } }; } };
}

/**
 * Creates temp folders and an operation runner for them.
 *
 * @param options - `{dependencies, environment}`: definition dependencies and extra environment (object)
 * @param work - `async ({runOperation, inputDirectory, outputDirectory, templatesDirectory}) => void` (function)
 * @returns Promise of work's result
 */
export async function withRunner({ dependencies = {}, environment = {} } = {}, work) {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-render-test-")));
  const directories = { inputDirectory: join(baseDirectory, "in"), outputDirectory: join(baseDirectory, "out"), templatesDirectory: join(baseDirectory, "templates") };
  for (const directory of Object.values(directories)) await mkdir(directory);
  const runOperation = createOperationRunner(createPluginDefinition({ platform: "linux", ...dependencies }), {
    THREE_RENDER_INPUT_DIRS: directories.inputDirectory, THREE_RENDER_OUTPUT_DIR: directories.outputDirectory, THREE_RENDER_TEMPLATES_DIR: directories.templatesDirectory, ...environment,
  });
  try {
    return await work({ runOperation, ...directories });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true });
  }
}
