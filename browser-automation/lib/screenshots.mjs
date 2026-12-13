/**
 * Screenshot files: written under a generated name (callers never choose paths) into a mode 700 folder with mode
 * 600 files, and this plugin's own screenshots older than 24 hours are deleted whenever a new one is saved.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { folderWriteFailure } from "./errors.mjs";

const SCREENSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Names writeScreenshotFile generates: <ISO timestamp>-<host>-<8 hex>.png. Other files are never touched.
const GENERATED_SCREENSHOT_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-z0-9._-]+-[0-9a-f]{8}\.png$/i;

/**
 * Writes a PNG into the screenshot directory.
 *
 * @param screenshotDirectory - BROWSER_AUTOMATION_SCREENSHOT_DIR (string)
 * @param pngBuffer - Image bytes (Buffer)
 * @param pageUrl - Page the screenshot shows; only its host goes into the file name (string)
 * @returns Absolute file path (Promise<string>)
 */
export async function writeScreenshotFile(screenshotDirectory, pngBuffer, pageUrl) {
  try {
    await mkdir(screenshotDirectory, { recursive: true, mode: 0o700 });
  } catch (folderError) {
    throw folderWriteFailure("save a screenshot", screenshotDirectory, folderError, "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR");
  }
  await deleteOldScreenshots(screenshotDirectory, Date.now() - SCREENSHOT_MAX_AGE_MS);
  const hostSlug = (new URL(pageUrl).hostname.replace(/[^a-z0-9.-]/gi, "_") || "page").slice(0, 60);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = join(screenshotDirectory, `${timestamp}-${hostSlug}-${randomBytes(4).toString("hex")}.png`);
  try {
    await writeFile(filePath, pngBuffer, { mode: 0o600, flag: "wx" });
  } catch (writeError) {
    throw folderWriteFailure("save a screenshot", screenshotDirectory, writeError, "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR");
  }
  return filePath;
}

/**
 * Deletes generated screenshots last modified before `cutoffTime`. Failures are logged, never thrown.
 *
 * @param screenshotDirectory - Directory to clean (string)
 * @param cutoffTime - Epoch milliseconds (number)
 * @returns Number of files deleted (Promise<number>)
 */
export async function deleteOldScreenshots(screenshotDirectory, cutoffTime) {
  let deletedCount = 0;
  try {
    for (const fileName of await readdir(screenshotDirectory)) {
      if (!GENERATED_SCREENSHOT_NAME.test(fileName)) continue;
      const filePath = join(screenshotDirectory, fileName);
      const fileStats = await stat(filePath).catch(() => null);
      if (!fileStats?.isFile() || fileStats.mtimeMs >= cutoffTime) continue;
      await unlink(filePath);
      deletedCount += 1;
    }
  } catch (cleanupError) {
    console.error(`[browser-automation] cleaning old screenshots failed: ${cleanupError?.message ?? cleanupError}`);
  }
  return deletedCount;
}
