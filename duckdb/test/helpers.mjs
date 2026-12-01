/**
 * Test helpers: a temporary project (graphrt.yaml, a workflows folder, data files) and a runner of the
 * real plugin operations as a workflow node of that project.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";

/** A month of a fictitious shop: store, customer email (personal data), amount, day. */
export const SALES_CSV = [
  "store,customer_email,amount,day",
  "Kemang,ana@example.com,120.5,2026-10-01",
  "Kemang,budi@example.com,80,2026-10-03",
  "Dago,ana@example.com,45,2026-10-04",
  "Dago,citra@example.com,30,2026-09-28",
  "Sudirman,dewi@example.com,200,2026-10-09",
].join("\n");

/**
 * Creates a temporary project and runs `work` with a node runner for it.
 *
 * @param options - `{environment, files}`: extra environment variables and `{relativePath: content}` files (object)
 * @param work - `async ({query, projectDirectory, outsideDirectory}) => void` (function)
 * @returns Promise of work's result
 */
export async function withProject({ environment = {}, files = {} } = {}, work) {
  const baseDirectory = await realpath(await mkdtemp(join(tmpdir(), "graphrt-duckdb-test-")));
  const projectDirectory = join(baseDirectory, "project");
  const outsideDirectory = join(baseDirectory, "outside");
  await mkdir(join(projectDirectory, "workflows"), { recursive: true });
  await mkdir(join(projectDirectory, "data"), { recursive: true });
  await mkdir(join(projectDirectory, "metrics"), { recursive: true });
  await mkdir(outsideDirectory, { recursive: true });
  await writeFile(join(projectDirectory, "graphrt.yaml"), "plugins: [plugins]\n");
  await writeFile(join(projectDirectory, "data", "sales.csv"), SALES_CSV);
  await writeFile(join(outsideDirectory, "secret.csv"), "token\nhunter2\n");
  for (const [relativePath, content] of Object.entries(files)) {
    await mkdir(join(projectDirectory, relativePath, ".."), { recursive: true });
    await writeFile(join(projectDirectory, relativePath), content);
  }
  const runOperation = createOperationRunner(createPluginDefinition(), environment);
  const workflowDir = join(projectDirectory, "workflows");
  const query = async (args, options = {}) => (await runOperation("query", args, { source: "node", workflowDir, ...options })).data;
  try {
    return await work({ query, projectDirectory, outsideDirectory, runOperation });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true });
  }
}
