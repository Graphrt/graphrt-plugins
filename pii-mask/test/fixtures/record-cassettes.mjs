/**
 * Re-records pii-mask/providers/cassettes from a scripted local model (no key, no cost, no network beyond localhost):
 *   node pii-mask/test/fixtures/record-cassettes.mjs
 * Run it again after changing the prompt of example.yaml; the cassettes then hold only the masked prompt and the reply.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedReply } from "./scripted-reply.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const providersDir = path.join(pluginDir, "providers");
const model = await startScriptedModel(scriptedReply);
const pluginsDir = await mkdtemp(path.join(tmpdir(), "pii-mask-record-"));
try {
  await symlink(pluginDir, path.join(pluginsDir, "pii-mask"), "junction");
  const recordingProviders = path.join(providersDir, "providers.record.tmp.yaml");
  await writeFile(recordingProviders, `providers:\n  - name: openai\n    kind: replay\n    cassettes: cassettes\n    mode: record\n    upstream: { kind: openai, base_url: "${model.url}", api_key_env: PII_MASK_RECORD_KEY }\n`);
  // Asynchronous on purpose: the scripted model lives in this process and must answer while graphrt runs.
  const child = spawn("graphrt", ["run", path.join(pluginDir, "example.yaml"), "--plugins", pluginsDir, "--providers", recordingProviders], {
    env: { ...process.env, PII_MASK_RECORD_KEY: "fake-key" },
    stdio: "inherit",
  });
  const [status] = await once(child, "exit");
  await rm(recordingProviders, { force: true });
  if (status !== 0) process.exitCode = status ?? 1;
} finally {
  await model.close();
  await rm(pluginsDir, { recursive: true, force: true });
}
