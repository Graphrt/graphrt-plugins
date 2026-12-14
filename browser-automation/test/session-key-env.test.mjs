import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientFactory } from "../lib/client.mjs";

const KEY = "BROWSER_AUTOMATION_SESSION_KEY";
const SECRET = Buffer.alloc(32, 7).toString("base64");

test("the plugin takes the key of the saved logins out of its process environment, and keeps using it", () => {
  const saved = process.env[KEY];
  try {
    process.env[KEY] = SECRET;
    const factory = createClientFactory();
    const first = factory.createClient({ environment: process.env });
    assert.equal(first.settings.sessionKey, SECRET);
    assert.equal(KEY in process.env, false, "a program this process starts no longer inherits the key");
    const later = factory.createClient({ environment: process.env });
    assert.equal(later.settings.sessionKey, SECRET, "a later call still has it");
  } finally {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  }
});

test("a copy of the environment given by a test is left alone", () => {
  const environment = { [KEY]: SECRET };
  const client = createClientFactory().createClient({ environment });
  assert.equal(client.settings.sessionKey, SECRET);
  assert.equal(environment[KEY], SECRET);
});
