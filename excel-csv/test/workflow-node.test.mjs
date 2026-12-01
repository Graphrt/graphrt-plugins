/**
 * What only workflow nodes get: the project folder as the input directory when EXCEL_CSV_INPUT_DIRS is unset,
 * and `max_memory_mb` for a large workbook. Agent tool calls get neither.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AS_NODE, AS_TOOL, SKIP_WITHOUT_LIBRARIES, withTableRunner } from "./helpers.mjs";

const options = { skip: SKIP_WITHOUT_LIBRARIES };
const NO_DIRECTORIES = { environment: { EXCEL_CSV_INPUT_DIRS: "", EXCEL_CSV_OUTPUT_DIR: "" } };
const SALES_CSV = "store,revenue\nKemang,150000\nDago,90000\n";

// A project folder with a graphrt.yaml, its workflows one folder down and the data next to them.
async function makeProject(projectFolder) {
  await writeFile(join(projectFolder, "graphrt.yaml"), "version: \"1\"\n");
  await mkdir(join(projectFolder, "workflows"));
  await mkdir(join(projectFolder, "data"));
  await writeFile(join(projectFolder, "data", "sales.csv"), SALES_CSV);
  return join(projectFolder, "workflows");
}

test("without EXCEL_CSV_INPUT_DIRS a node reads below its project folder, relative paths start there", options, () =>
  withTableRunner(NO_DIRECTORIES, async ({ runOperation, outsideDirectory }) => {
    const workflowDir = await makeProject(outsideDirectory);
    const { data } = await runOperation("read", { input: "data/sales.csv" }, { ...AS_NODE, workflowDir });
    assert.equal(data.path, join(outsideDirectory, "data", "sales.csv"));
    assert.deepEqual(data.rows, [{ store: "Kemang", revenue: "150000" }, { store: "Dago", revenue: "90000" }]);
    const absolute = await runOperation("read", { input: join(outsideDirectory, "data", "sales.csv") }, { ...AS_NODE, workflowDir });
    assert.equal(absolute.data.row_count, 2);
  }));

test("the project folder default is for nodes only: a tool call, or a node without workflowDir, gets setup_required", options, () =>
  withTableRunner(NO_DIRECTORIES, async ({ runOperation, outsideDirectory }) => {
    const workflowDir = await makeProject(outsideDirectory);
    await assert.rejects(runOperation("read", { input: "data/sales.csv" }, { ...AS_TOOL, workflowDir }), { kind: "setup_required" });
    await assert.rejects(runOperation("read", { input: "data/sales.csv" }, AS_NODE), { kind: "setup_required" });
  }));

test("a node outside the project folder is not_found; EXCEL_CSV_INPUT_DIRS wins over the project folder", options, () =>
  withTableRunner(NO_DIRECTORIES, async ({ runOperation, outsideDirectory, inputDirectory }) => {
    const workflowDir = await makeProject(outsideDirectory);
    await writeFile(join(inputDirectory, "secret.csv"), "a\n1\n");
    await assert.rejects(runOperation("read", { input: join(inputDirectory, "secret.csv") }, { ...AS_NODE, workflowDir }), { kind: "not_found" });
  }).then(() =>
    withTableRunner({}, async ({ runOperation, outsideDirectory, inputDirectory }) => {
      const workflowDir = await makeProject(outsideDirectory);
      await writeFile(join(inputDirectory, "sales.csv"), SALES_CSV);
      const { data } = await runOperation("read", { input: "sales.csv" }, { ...AS_NODE, workflowDir });
      assert.equal(data.path, join(inputDirectory, "sales.csv"));
      await assert.rejects(runOperation("read", { input: join(outsideDirectory, "data", "sales.csv") }, { ...AS_NODE, workflowDir }), { kind: "not_found" });
    })));

test("max_memory_mb: a node may raise the worker's memory budget for one read; a tool call is permission_denied", options, () =>
  withTableRunner({}, async ({ runOperation, inputDirectory }) => {
    await writeFile(join(inputDirectory, "sales.csv"), SALES_CSV);
    const { data } = await runOperation("read", { input: "sales.csv", max_memory_mb: 2048 }, AS_NODE);
    assert.equal(data.row_count, 2);
    await assert.rejects(runOperation("read", { input: "sales.csv", max_memory_mb: 2048 }, AS_TOOL), { kind: "permission_denied", message: /max_memory_mb/ });
  }));
