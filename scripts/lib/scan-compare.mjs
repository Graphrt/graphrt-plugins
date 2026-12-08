/**
 * The engine's `compare(approved, approved_sha256, new)` (Graphrt/graphrt#305, crate graphrt-plugin-scan) decides whether
 * an update changes nothing but code proven safe and version numbers. It is Rust and this repo is not, so the review queue
 * asks a program for it: the path in `GRAPHRT_PLUGIN_COMPARE`. Without that variable, or when the program fails or says
 * anything this module does not understand, there is no answer, and no answer is never "eligible" (the label is then not set).
 *
 * The program is called without a shell, with only file paths and a sha256 (hex) as arguments:
 *   <program> --approved <report.json> --approved-sha256 <hex> --new <report.json>
 * and prints the `Comparison` as JSON on stdout (`eligible`, `reasons`, `inherited`, `changed`, `new_files`, `removed`, `added`).
 * Each report file is the `report` of a scan record.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeComparison } from "./scan-report.mjs";

export const COMPARE_PROGRAM_VARIABLE = "GRAPHRT_PLUGIN_COMPARE";
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * @returns The normalised comparison or null (object|null)
 */
export function compareWithEngine({ program, baselineRecord, baselineSha256, record, workDirectory, run = spawnSync }) {
  if (!program || !baselineRecord || !SHA256.test(baselineSha256 ?? "")) return null;
  const approvedPath = join(workDirectory, "compare-approved.json");
  const newPath = join(workDirectory, "compare-new.json");
  writeFileSync(approvedPath, JSON.stringify(baselineRecord.report));
  writeFileSync(newPath, JSON.stringify(record.report));
  const result = run(program, ["--approved", approvedPath, "--approved-sha256", baselineSha256, "--new", newPath], { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  try {
    return normalizeComparison(JSON.parse(result.stdout));
  } catch {
    return null;
  }
}
