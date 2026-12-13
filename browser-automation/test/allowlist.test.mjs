import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertUrlAllowed, hasAllowedDomains, isHostAllowed, parseAllowedDomains, readStoredAllowlist, restrictAllowlist } from "../lib/allowlist.mjs";

describe("parseAllowedDomains", () => {
  test("reads exact hosts and wildcard suffixes, lower-cased and de-duplicated", () => {
    assert.deepEqual(parseAllowedDomains("Tasks.Example.com, *.corp.example\n tasks.example.com"), { exact: ["tasks.example.com"], wildcardSuffixes: ["corp.example"] });
    assert.deepEqual(parseAllowedDomains(undefined), { exact: [], wildcardSuffixes: [] });
    assert.deepEqual(parseAllowedDomains("  "), { exact: [], wildcardSuffixes: [] });
  });

  for (const badEntry of ["*", "*.com", "*.", "a.*.example.com", "https://tasks.example.com", "tasks.example.com:8443", "tasks.example.com/board", "user@tasks.example.com", "bad_host.example", "-bad.example", "exa*mple.com"]) {
    test(`refuses ${JSON.stringify(badEntry)} when the list is read`, () => {
      assert.throws(() => parseAllowedDomains(badEntry), (error) => error.kind === "invalid_input" && /BROWSER_AUTOMATION_ALLOWED_DOMAINS/.test(error.message));
    });
  }

  test("refuses more than 50 entries", () => {
    const many = Array.from({ length: 51 }, (_, index) => `h${index}.example.com`).join(",");
    assert.throws(() => parseAllowedDomains(many), /at most 50/);
  });
});

describe("isHostAllowed", () => {
  const allowlist = parseAllowedDomains("tasks.example.com,*.corp.example,127.0.0.1");
  const cases = [
    ["tasks.example.com", true],
    ["TASKS.EXAMPLE.COM", true],
    ["tasks.example.com.", true],
    ["example.com", false],
    ["evil-tasks.example.com", false],
    ["tasks.example.com.evil.test", false],
    ["a.corp.example", true],
    ["a.b.corp.example", true],
    ["corp.example", false],
    ["xcorp.example", false],
    ["127.0.0.1", true],
    ["127.0.0.2", false],
    ["", false],
    // IDN and look-alikes: compared in punycode, so a Cyrillic "а" is not an ASCII "a".
    ["tаsks.example.com", false],
    ["xn--tsks-6cd.example.com", false],
  ];
  for (const [host, expected] of cases) test(`${JSON.stringify(host)} → ${expected}`, () => assert.equal(isHostAllowed(allowlist, host), expected));

  test("an internationalised entry matches its own punycode host only", () => {
    const idn = parseAllowedDomains("bücher.example");
    assert.deepEqual(idn.exact, ["xn--bcher-kva.example"]);
    assert.equal(isHostAllowed(idn, new URL("http://bücher.example/").hostname), true);
    assert.equal(isHostAllowed(idn, "bucher.example"), false);
  });
});

describe("assertUrlAllowed", () => {
  test("fails closed with a pointed message when nothing is configured", () => {
    assert.equal(hasAllowedDomains(parseAllowedDomains("")), false);
    assert.throws(() => assertUrlAllowed(parseAllowedDomains(""), "https://tasks.example.com/"), (error) => error.kind === "permission_denied" && /is not set/.test(error.message));
  });

  test("refuses hosts off the list and unparsable URLs, accepts listed ones", () => {
    const allowlist = parseAllowedDomains("tasks.example.com");
    assertUrlAllowed(allowlist, "https://tasks.example.com/board?x=1");
    assert.throws(() => assertUrlAllowed(allowlist, "https://other.example.com/"), (error) => error.kind === "permission_denied" && /other\.example\.com/.test(error.message));
    assert.throws(() => assertUrlAllowed(allowlist, "not a url"), (error) => error.kind === "permission_denied");
  });
});

describe("restrictAllowlist", () => {
  const current = parseAllowedDomains("tasks.example.com, *.corp.example, other.example");
  const bound = parseAllowedDomains("tasks.example.com, other.example");
  const narrowed = restrictAllowlist(current, bound);

  test("a host passes only when BOTH the current list and the profile's list have it", () => {
    assert.equal(isHostAllowed(narrowed, "tasks.example.com"), true);
    assert.equal(isHostAllowed(narrowed, "other.example"), true);
    assert.equal(isHostAllowed(narrowed, "x.corp.example"), false, "allowed now, but the profile was not saved for it");
    assert.equal(isHostAllowed(restrictAllowlist(bound, parseAllowedDomains("tasks.example.com")), "other.example"), false, "saved for it, but the owner no longer lists it");
    assert.equal(isHostAllowed(current, "x.corp.example"), true, "the original list is not changed");
  });

  test("a stored allowlist is read back only in the exact expected shape", () => {
    assert.deepEqual(readStoredAllowlist({ exact: ["tasks.example.com", "127.0.0.1"], wildcardSuffixes: ["corp.example"] }), { exact: ["tasks.example.com", "127.0.0.1"], wildcardSuffixes: ["corp.example"] });
    for (const bad of [null, "x", {}, { exact: "a", wildcardSuffixes: [] }, { exact: ["*"], wildcardSuffixes: [] }, { exact: [], wildcardSuffixes: [5] }, { exact: ["a b"], wildcardSuffixes: [] }]) {
      assert.equal(readStoredAllowlist(bad), null, JSON.stringify(bad));
    }
  });
});
