/**
 * Reads the workflow file and gives the tests its `code` nodes as functions, so the logic that decides a verdict is tested
 * with plain objects, without graphrt, a browser or a model. The workflow stays one YAML file: nothing is generated.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKFLOW_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "ga4-web.yaml");
const source = readFileSync(WORKFLOW_PATH, "utf8");
const lines = source.split("\n");
const NODE_START = /^ {4}- (?:id: |\{ ?id: )([A-Za-z0-9_]+)/;

/**
 * The lines of one node of the workflow.
 *
 * @param id - Node id (string)
 * @returns The node's lines, from its `- id:` line to the line before the next node (string[])
 */
export function nodeLines(id) {
  const start = lines.findIndex((line) => NODE_START.exec(line)?.[1] === id);
  if (start < 0) throw new Error(`the workflow has no node ${id}`);
  let end = start + 1;
  while (end < lines.length && !NODE_START.test(lines[end]) && !/^ {2}edges:/.test(lines[end]) && !/^ {4}# -{10,}/.test(lines[end])) end += 1;
  return lines.slice(start, end);
}

/** All node ids, in file order. */
export function nodeIds() {
  return lines.map((line) => NODE_START.exec(line)?.[1]).filter(Boolean);
}

/** The text of a node's `code: |` block, dedented. */
export function codeOf(id) {
  const block = nodeLines(id);
  const at = block.findIndex((line) => /^\s+code: \|\s*$/.test(line));
  if (at < 0) throw new Error(`node ${id} has no code block`);
  const indent = /^(\s+)code:/.exec(block[at])[1].length;
  const body = [];
  for (const line of block.slice(at + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    body.push(line.slice(indent + 2));
  }
  return body.join("\n");
}

/**
 * A code node as a JavaScript function.
 *
 * @param id - Node id (string)
 * @returns `main(args)` of the node (function)
 */
export function codeNode(id) {
  // The engine in graphrt runs the same source in QuickJS; Node is close enough for these plain functions.
  return new Function(`${codeOf(id)}\nreturn main;`)();
}

/** The whole file as text, for structural assertions. */
export const workflowText = source;
