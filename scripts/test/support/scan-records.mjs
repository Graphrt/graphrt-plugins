/** Scan records as the marketplace scanner writes them (graphrt.scan/1), for the gate and report tests. */
import { sha256Hex } from "../../lib/plugin-package.mjs";

/** The time the fixtures are read at: an hour after their scans. */
export const NOW = new Date("2026-12-08T02:00:00Z");
export const SUBMISSION_ID = "20261208-0123456789ab";
export const sha = (text) => sha256Hex(Buffer.from(text));

export function file(path, content = path, extra = {}) {
  return { path, sha256: sha(content), bytes: content.length, class: "source", findings: [], ...extra };
}

export function scanRecord({ sha256, version = "1.1.0", files, findings = [], verdict, added = [], baselineCompared = true, overrides = {}, report = {}, compare } = {}) {
  const worst = findings.some((finding) => finding.class === "block") ? "reject" : findings.some((finding) => finding.class === "review") ? "review" : "clean";
  return {
    schema: "graphrt.scan/1",
    sha256,
    submission: SUBMISSION_ID,
    scanned_at: "2026-12-08T01:00:00Z",
    scanner: "scanner/0.5.0",
    feeds: [{ name: "clamav", version: "1", fetched_at: "2026-12-08T00:00:00Z", age_seconds: 3600, stale: false }],
    layers: { clamav: true, yara: true, osv: true },
    failure: null,
    baseline: { state: "none" },
    diff: null,
    report: {
      ruleset: "plugin-scan/1", sha256, plugin: "acme-crm", version, verdict: verdict ?? worst, complete: true, findings,
      capabilities: { manifest: { network: true, secrets: false, env: ["ACME_TOKEN"], files: [] }, observed: ["net.http"], domains: ["acme.example"], commands: [], dependencies: { direct: { zod: "3" } } },
      baseline_compared: baselineCompared, permissions_added: added, stats: {},
      ...(files ? { files } : {}), ...report,
    },
    ...(compare ? { compare } : {}),
    ...overrides,
  };
}

export const finding = (code, className, path, line, message = `${code} here`) => ({ code, class: className, ...(path ? { file: path } : {}), ...(line ? { line } : {}), message });
