import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import { channelForVersion, isPrereleaseVersion } from "../lib/marketplace.mjs";

test("only a pre-release suffix makes a version a pre-release; 0.x and 1.x releases are normal", () => {
  for (const version of ["0.1.0", "0.9.3", "1.0.0", "1.4.2", "2.0.0"]) {
    assert.equal(isPrereleaseVersion(version), false, version);
    assert.equal(channelForVersion(version), "stable", version);
  }
  for (const version of ["1.0.0-beta.1", "1.0.0-rc.2", "0.3.0-dev", "2.1.0-alpha"]) {
    assert.equal(isPrereleaseVersion(version), true, version);
    assert.equal(channelForVersion(version), "beta", version);
  }
  assert.throws(() => isPrereleaseVersion("1.0"), /not a semver version/);
});

test("the release scripts decide the GitHub pre-release flag with isPrereleaseVersion, not by the 0. prefix", () => {
  for (const file of ["scripts/publish-plugins.mjs", "scripts/lib/community-ingest.mjs"]) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    assert.match(text, /isPrereleaseVersion\(/, file);
    assert.doesNotMatch(text, /startsWith\("0\."\)/, `${file} must not treat 0.x as a pre-release`);
  }
});
