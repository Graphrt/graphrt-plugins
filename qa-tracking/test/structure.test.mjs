/** What the workflow file promises, checked without running it: the nodes exist, the model is cheap and used twice at most, nothing unsafe is written. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { findGraphrt, run } from "./harness.mjs";
import { codeOf, nodeIds, nodeLines, workflowText } from "./workflow-code.mjs";

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const manifest = (plugin) => JSON.parse(readFileSync(join(repository, plugin, "graphrt-plugin.json"), "utf8"));
const typeOf = (id) => /type: ([\w.-]+)/.exec(nodeLines(id).join("\n"))[1];
const edges = [...workflowText.matchAll(/- \{ source: (\w+), target: (\w+)(?:, handle: ("?[\w-]+"?))? \}/g)].map((match) => ({ source: match[1], target: match[2], handle: match[3]?.replaceAll('"', "") }));

describe("the nodes the workflow uses exist", () => {
  test("every plugin node is an operation its plugin really has", () => {
    const kinds = new Set(["notion-api", "slack", "state-store", "browser-automation"].flatMap((plugin) => manifest(plugin).nodes.map((node) => node.kind)));
    const used = nodeIds().map(typeOf).filter((type) => type.includes("."));
    assert.ok(used.length >= 15);
    for (const type of used) assert.ok(kinds.has(type), `${type} is not an operation of notion-api, slack, state-store or browser-automation`);
  });

  test("the web actions of the design are there: goto is `open`, then click, scroll, drag, and the GA4 reader", () => {
    const used = new Set(nodeIds().map(typeOf));
    for (const type of ["browser-automation.open", "browser-automation.click", "browser-automation.scroll", "browser-automation.drag", "browser-automation.network_log", "browser-automation.wait_for", "browser-automation.screenshot", "browser-automation.close"]) assert.ok(used.has(type), type);
  });

  test("every edge connects nodes that exist", () => {
    const ids = new Set(nodeIds());
    assert.ok(edges.length > 60);
    for (const edge of edges) assert.ok(ids.has(edge.source) && ids.has(edge.target), JSON.stringify(edge));
  });
});

describe("cost: the model is cheap, deterministic and used where only a model can help", () => {
  const modelNodes = () => nodeIds().filter((id) => ["parameter-extractor", "llm", "agent", "question-classifier", "system-one"].includes(typeOf(id)));

  test("exactly two model nodes: the Context Builder and the judge of unclear rules; no agent", () => {
    assert.deepEqual(modelNodes(), ["ctx", "judge"]);
    assert.equal(typeOf("ctx"), "parameter-extractor");
    assert.equal(typeOf("judge"), "llm");
  });

  test("both use a small model at temperature 0 with a short answer limit", () => {
    for (const id of modelNodes()) {
      const text = nodeLines(id).join("\n");
      assert.match(text, /name: gpt-4o-mini/, id);
      assert.match(text, /temperature: 0\b/, id);
      assert.match(text, /max_tokens: \d{3}\b/, id);
    }
  });

  test("the judge runs only for a verdict the rules left Ambiguous; the lint gate comes before the Context Builder", () => {
    assert.ok(edges.some((edge) => edge.source === "need_judge" && edge.target === "judge" && edge.handle === "judge"));
    assert.ok(edges.some((edge) => edge.source === "lint_gate" && edge.target === "ctx" && edge.handle === "false"));
    assert.ok(edges.some((edge) => edge.source === "lint_gate" && edge.target === "v_lint" && edge.handle === "bad"));
    assert.deepEqual(edges.filter((edge) => edge.target === "ctx").map((edge) => edge.source), ["lint_gate"]);
    assert.deepEqual(edges.filter((edge) => edge.target === "judge").map((edge) => edge.source), ["need_judge"]);
  });

  test("the jobs run one after the other, and an iteration stops on an error rather than guessing", () => {
    for (const id of ["each", "humans"]) {
      const text = nodeLines(id).join("\n");
      assert.match(text, /is_parallel: false/);
      assert.match(text, /error_handle_mode: terminated/);
    }
  });
});

describe("safety", () => {
  test("Notion is only written for a decided verdict: after the Ambiguous gate, or after a person answered", () => {
    assert.deepEqual(edges.filter((edge) => edge.target === "write").map((edge) => [edge.source, edge.handle]), [["is_ambiguous", "false"]]);
    assert.deepEqual(edges.filter((edge) => edge.target === "h_write").map((edge) => edge.source), ["h_map"]);
    assert.deepEqual(edges.filter((edge) => edge.target === "h_map").map((edge) => edge.source), ["ask", "ask", "ask", "ask"]);
  });

  test("the browser is closed before anything is compared or a person is asked (a pause ends the plugin process)", () => {
    assert.ok(edges.some((edge) => edge.source === "close" && edge.target === "compare"));
    assert.ok(edges.some((edge) => edge.source === "close_pending" && edge.target === "v_action"));
    assert.ok(edges.some((edge) => edge.source === "open" && edge.target === "v_open" && edge.handle === "fail-branch"));
  });

  test("a Pass is remembered only after Notion accepted the write, and a person's Pass too", () => {
    assert.ok(edges.some((edge) => edge.source === "write" && edge.target === "has_shot"), "the screenshot step comes after the write");
    assert.deepEqual(edges.filter((edge) => edge.target === "is_pass").map((edge) => edge.source).sort(), ["attach", "has_shot"]);
    assert.ok(edges.some((edge) => edge.source === "is_pass" && edge.target === "mark_pass" && edge.handle === "pass"));
    assert.deepEqual(edges.filter((edge) => edge.target === "h_is_pass").map((edge) => edge.source).sort(), ["h_attach", "h_has_shot"]);
  });

  test("the model never chooses where the browser goes, and no credential is written in the file", () => {
    assert.match(nodeLines("open").join("\n"), /url: "\{\{#spec\.page_url#\}\}"/);
    assert.match(codeOf("spec"), /base_origin \+ path/);
    for (const pattern of [/ntn_[A-Za-z0-9]{10,}/, /xox[bp]-[A-Za-z0-9-]{10,}/, /sk-[A-Za-z0-9]{20,}/, /password/i]) assert.doesNotMatch(workflowText, pattern);
  });

  test("the Notion columns are plain `values` of the write nodes (notion-api drops the `<key>_raw` graphrt adds inside a map)", () => {
    for (const [id, verdict] of [["write", "pick_verdict.output.verdict"], ["h_write", "h_map.verdict"]]) {
      const text = nodeLines(id).join("\n");
      assert.match(text, new RegExp(`Testing Result: "\\{\\{#${verdict.replaceAll(".", "\\.")}#\\}\\}"`), id);
      assert.match(text, /Test Note: /, id);
    }
    assert.equal(nodeIds().includes("put"), false, "no node builds the map any more");
  });

  test("a screenshot is uploaded and attached as an image, only when there is one, and its failure never changes the verdict", () => {
    for (const [gate, upload, attach, file] of [["has_shot", "upload", "attach", "pick_verdict.output.screenshot"], ["h_has_shot", "h_upload", "h_attach", "humans.item.screenshot"]]) {
      assert.equal(typeOf(upload), "notion-api.upload_file");
      assert.equal(typeOf(attach), "notion-api.attach_file");
      assert.match(nodeLines(upload).join("\n"), new RegExp(`file: "\\{\\{#${file.replaceAll(".", "\\.")}#\\}\\}"`));
      assert.match(nodeLines(attach).join("\n"), /block_type: image/);
      for (const id of [upload, attach]) assert.match(nodeLines(id).join("\n"), /on_error: \{ strategy: default-value/, id);
      assert.ok(edges.some((edge) => edge.source === gate && edge.target === upload && edge.handle === "shot"));
      assert.ok(edges.some((edge) => edge.source === upload && edge.target === attach));
    }
    assert.doesNotMatch(workflowText, /Screenshot \(lokal\)/, "no local path in the Test Note");
  });

  test("every page of the database is read: a loop with a cursor, a bounded number of rounds", () => {
    assert.equal(typeOf("paging"), "loop");
    assert.equal(typeOf("query"), "notion-api.query_database");
    const text = nodeLines("paging").join("\n");
    assert.match(text, /loop_count: 20\b/);
    assert.match(text, /comparison_operator: is, value: "no"/);
    assert.match(nodeLines("query").join("\n"), /cursor: "\{\{#paging\.cursor#\}\}"/);
    assert.match(nodeLines("query").join("\n"), /limit: "\{\{#start\.page_size#\}\}"/);
    assert.ok(edges.some((edge) => edge.source === "paging" && edge.target === "plan"));
  });

  test("no code node reads the network, the disk or the clock: they only decide", () => {
    for (const id of nodeIds().filter((node) => typeOf(node) === "code")) assert.doesNotMatch(codeOf(id), /\b(fetch|require|import|process|Date\.now|new Date|Math\.random|eval)\b/, id);
  });
});

describe("the docs match the workflow, in English and in Indonesian", () => {
  const readmes = { English: readFileSync(join(repository, "qa-tracking", "README.md"), "utf8"), Indonesian: readFileSync(join(repository, "qa-tracking", "README.id.md"), "utf8") };
  const columns = [...codeOf("plan").match(/var COLUMNS = \{([^}]*)\}/)[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);

  test("every Notion column the plan reads, the snippet column and the five verdicts are documented", () => {
    assert.ok(columns.length >= 8, columns.join(", "));
    for (const [language, text] of Object.entries(readmes)) {
      for (const name of [...columns, "Snippet Web", "Test Note", "Pass", "Failed", "Pending", "Not implemented", "Ambiguous"]) assert.ok(text.includes(`\`${name}\``) || text.includes(`**${name}**`), `${language}: ${name}`);
    }
  });

  test("every node a README names in code font that looks like a node id exists, and every trigger is explained", () => {
    const ids = new Set(nodeIds());
    for (const [language, text] of Object.entries(readmes)) {
      for (const id of ["paging", "query", "plan", "seen", "pick", "ctx", "spec", "route", "compare", "judge", "pick_verdict", "write", "upload", "attach", "mark_pass", "humans", "summary", "slack"]) {
        assert.ok(ids.has(id), `the workflow has no node ${id}`);
        assert.ok(text.includes(`\`${id}\``), `${language}: node ${id} is not described`);
      }
      for (const trigger of ["onLoad", "onClick", "onElementVisible", "onSwipe"]) assert.ok(text.includes(`\`${trigger}\``), `${language}: ${trigger}`);
      for (const rule of ["equals", "present", "null", "array", "index", "regex", "unclear"]) assert.ok(text.includes(`\`${rule}\``), `${language}: rule ${rule}`);
    }
  });

  test("both READMEs link to each other and the workflow names its README", () => {
    assert.match(readmes.English, /\(README\.id\.md\)/);
    assert.match(readmes.Indonesian, /\(README\.md\)/);
    assert.match(workflowText, /Read README\.md in this folder/);
  });
});

describe("with a real graphrt", { skip: (await findGraphrt()) ? false : "needs graphrt 0.13 or newer (QA_TRACKING_GRAPHRT or the PATH)" }, () => {
  test("`graphrt validate` accepts the workflow with the shipped plugins", async () => {
    const result = await run(await findGraphrt(), ["validate", join(repository, "qa-tracking", "ga4-web.yaml"), "--plugins", repository, "--no-default-plugins"], { env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /ga4-web\.yaml: ok/);
  });
});
