import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseAllowedDomains } from "../lib/allowlist.mjs";
import { createNavigationPolicy, createNavigationRateLimiter } from "../lib/navigation-policy.mjs";

const allowlist = parseAllowedDomains("tasks.example.com,*.corp.example");

describe("createNavigationRateLimiter", () => {
  test("allows N per host per minute and forgets older navigations", () => {
    let clock = 0;
    const limiter = createNavigationRateLimiter({ maxPerMinute: 2, now: () => clock });
    assert.equal(limiter.tryConsume("a.example"), true);
    assert.equal(limiter.tryConsume("a.example"), true);
    assert.equal(limiter.tryConsume("a.example"), false);
    assert.equal(limiter.tryConsume("b.example"), true, "another host has its own allowance");
    clock = 61000;
    assert.equal(limiter.tryConsume("a.example"), true);
  });
});

describe("createNavigationPolicy", () => {
  const build = ({ robots = null, maxPerMinute = 100 } = {}) => {
    const robotsChecks = [];
    const robotsChecker = robots ? { isAllowed: async (url) => (robotsChecks.push(url), robots(url)) } : null;
    const policy = createNavigationPolicy({ allowlist, robotsChecker, rateLimiter: createNavigationRateLimiter({ maxPerMinute }) });
    return { policy, robotsChecks };
  };

  test("allows listed hosts and records nothing", async () => {
    const { policy } = build();
    assert.equal(await policy.isAllowed("https://tasks.example.com/board"), true);
    assert.equal(await policy.isAllowed("https://a.corp.example/x"), true);
    assert.equal(policy.takeViolation(), null);
  });

  test("refuses an unlisted host with the real kind and keeps the first refusal until taken", async () => {
    const { policy } = build();
    assert.equal(await policy.isAllowed("https://other.example/"), false);
    assert.equal(await policy.isAllowed("https://another.example/"), false);
    assert.deepEqual(policy.takeViolation(), { kind: "domain", url: "https://other.example/", reason: "host other.example is not in the allowlist" });
    assert.equal(policy.takeViolation(), null);
  });

  test("a refused URL asked again within the reuse window is still reported once more", async () => {
    const { policy } = build();
    await policy.isAllowed("https://other.example/");
    policy.takeViolation();
    assert.equal(await policy.isAllowed("https://other.example/"), false);
    assert.equal(policy.takeViolation().kind, "domain");
  });

  test("counts one navigation once even when the route and the request guard both ask", async () => {
    const { policy } = build({ maxPerMinute: 1 });
    assert.equal(await policy.isAllowed("https://tasks.example.com/board"), true);
    assert.equal(await policy.isAllowed("https://tasks.example.com/board"), true);
    assert.equal(await policy.isAllowed("https://tasks.example.com/other"), false);
    assert.equal(policy.takeViolation().kind, "limit");
  });

  test("asks robots.txt only for listed hosts, and a disallow is a robots violation", async () => {
    const { policy, robotsChecks } = build({ robots: (url) => !url.endsWith("/private") });
    assert.equal(await policy.isAllowed("https://tasks.example.com/private"), false);
    assert.equal(policy.takeViolation().kind, "robots");
    assert.equal(await policy.isAllowed("https://elsewhere.example/x"), false);
    assert.deepEqual(robotsChecks, ["https://tasks.example.com/private"]);
  });

  test("a URL without a host (about:blank, data:) is refused", async () => {
    const { policy } = build();
    assert.equal(await policy.isAllowed("data:text/html,hi"), false);
    assert.equal(policy.takeViolation().kind, "domain");
  });
});
