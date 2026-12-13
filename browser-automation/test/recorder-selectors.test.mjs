import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { chooseTarget, describeChoice, isTemplateSafe, looksGeneratedId, looksVolatileText } from "../lib/recorder-selectors.mjs";

const candidate = (kind, target, matches = 1, same = true) => ({ kind, target, matches, same });

describe("generated ids and volatile text", () => {
  const generated = [":r1:", "ember123", "css-1x2y3z4", "radix-:r3:", "3f2504e0-4f89-41d3-9a0c-0305e82c3301", "a1b2c3d4e5f6a7b8c9", "task-row-1043", "x", "mui-12345"];
  const stable = ["search", "status", "notify", "login-form", "main-nav", "task-board"];
  for (const id of generated) test(`${id} looks generated`, () => assert.equal(looksGeneratedId(id), true));
  for (const id of stable) test(`${id} looks stable`, () => assert.equal(looksGeneratedId(id), false));

  test("text with counts, dates, times and long numbers is volatile; plain words and names are not", () => {
    for (const text of ["3 tugas baru", "TASK-1042", "Updated 12:30", "12/05/2026", "Hari ini", "5 minutes ago"]) assert.equal(looksVolatileText(text), true, text);
    for (const text of ["Selesai", "Laporan Q4", "Simpan perubahan", "Kirim"]) assert.equal(looksVolatileText(text), false, text);
  });
});

describe("chooseTarget ranking", () => {
  test("a test id beats role+name, which beats label, id, text, attributes and a structural path", () => {
    const all = [
      candidate("structural", { css: "main > button" }),
      candidate("attribute", { css: 'a[href="/x"]' }),
      candidate("text", { text: "Simpan", exact: true }),
      candidate("id", { css: "#save" }),
      candidate("label", { label: "Simpan", exact: true }),
      candidate("role", { role: "button", name: "Simpan", exact: true }),
      candidate("testid", { css: '[data-testid="save"]' }),
    ];
    const choice = chooseTarget({ candidates: all });
    assert.deepEqual(choice.primary, { css: '[data-testid="save"]' });
    assert.equal(choice.kind, "testid");
    assert.deepEqual(chooseTarget({ candidates: all.slice(0, 6) }).primary, { role: "button", name: "Simpan", exact: true });
    assert.equal(chooseTarget({ candidates: all.slice(0, 4) }).kind, "id");
    assert.equal(chooseTarget({ candidates: all.slice(0, 3) }).kind, "text");
    assert.equal(chooseTarget({ candidates: all.slice(0, 2) }).kind, "attribute");
    const last = chooseTarget({ candidates: all.slice(0, 1) });
    assert.equal(last.kind, "structural");
    assert.equal(last.brittle, true, "only a structural path is marked fragile");
  });

  test("a candidate that matches several elements, or not this one, is never used", () => {
    const choice = chooseTarget({ candidates: [candidate("role", { role: "button", name: "Selesai", exact: true }, 3), candidate("label", { label: "x", exact: true }, 1, false), candidate("text", { text: "Ok", exact: true })] });
    assert.equal(choice.kind, "text");
    assert.equal(chooseTarget({ candidates: [candidate("role", { role: "button", name: "A", exact: true }, 2)] }), null);
  });

  test("a generated id is skipped, a stable one used; volatile text ranks below an attribute selector", () => {
    assert.equal(chooseTarget({ candidates: [candidate("id", { css: "#:r1:" }), candidate("attribute", { css: "a[title=\"t\"]" })] }).kind, "attribute");
    assert.equal(chooseTarget({ candidates: [candidate("id", { css: "#search" })] }).kind, "id");
    const volatile = chooseTarget({ candidates: [candidate("text", { text: "3 tugas baru", exact: true }), candidate("attribute", { css: "a[title=\"t\"]" })] });
    assert.equal(volatile.kind, "attribute");
  });

  test("strings from the page that hold template syntax are never used", () => {
    assert.equal(isTemplateSafe({ text: "{{#start.x#}}" }), false);
    const choice = chooseTarget({ candidates: [candidate("role", { role: "button", name: "{{#start.secret#}}", exact: true }), candidate("text", { text: "Ok", exact: true })] });
    assert.equal(choice.kind, "text");
  });

  test("a target that breaks the contract (an engine prefix, an unknown role) is dropped", () => {
    const choice = chooseTarget({ candidates: [candidate("attribute", { css: "xpath=//a" }), candidate("role", { role: "banana", name: "x", exact: true }), candidate("text", { text: "Ok", exact: true })] });
    assert.equal(choice.kind, "text");
  });

  test("inside a repeated row the scoped target wins over a global structural path, and carries `within`", () => {
    const element = {
      candidates: [candidate("role", { role: "button", name: "Selesai", exact: true }, 3), candidate("structural", { css: "table > tr:nth-of-type(2) > td > button" })],
      container: { role: "row", has_text: "Laporan Q4", matches: 1, candidates: [candidate("role", { role: "button", name: "Selesai", exact: true })] },
    };
    const choice = chooseTarget(element);
    assert.deepEqual(choice.primary, { role: "button", name: "Selesai", exact: true, within: { role: "row", has_text: "Laporan Q4" } });
    assert.equal(choice.scoped, true);
    assert.equal(choice.brittle, false);
    assert.equal(describeChoice(choice), 'button "Selesai" in row "Laporan Q4"');
  });

  test("a globally unique role+name stays global even when a row context exists", () => {
    const element = {
      candidates: [candidate("role", { role: "button", name: "Simpan", exact: true })],
      container: { role: "row", has_text: "Laporan", matches: 1, candidates: [candidate("role", { role: "button", name: "Simpan", exact: true })] },
    };
    assert.equal(chooseTarget(element).scoped, false);
  });

  test("a row that is not unique on the page is not used as scope", () => {
    const element = {
      candidates: [candidate("structural", { css: "tr:nth-of-type(2) > td > button" })],
      container: { role: "row", has_text: "Laporan", matches: 2, candidates: [candidate("role", { role: "button", name: "Selesai", exact: true })] },
    };
    assert.equal(chooseTarget(element).brittle, true);
  });

  test("fallbacks are the next best targets of other kinds, never a structural path, volatile text or a repeat", () => {
    const choice = chooseTarget({
      candidates: [
        candidate("role", { role: "button", name: "Simpan", exact: true }),
        candidate("testid", { css: '[data-testid="save"]' }),
        candidate("text", { text: "Simpan", exact: true }),
        candidate("attribute", { css: 'button[title="Simpan"]' }),
        candidate("structural", { css: "main > button" }),
      ],
    });
    assert.deepEqual(choice.primary, { css: '[data-testid="save"]' });
    assert.deepEqual(choice.fallbacks, [{ role: "button", name: "Simpan", exact: true }, { text: "Simpan", exact: true }]);
    assert.equal(chooseTarget({ candidates: [candidate("structural", { css: "main > button" })] }).fallbacks.length, 0);
  });
});
