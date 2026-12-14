import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { describeUrl, isSensitiveName, maskValue, stripQuery } from "../lib/network-masking.mjs";

describe("network masking", () => {
  test("names that carry secrets hide their value", () => {
    for (const name of ["token", "access_token", "api_key", "apikey", "code", "auth_code", "email", "user_mail", "password", "passwd", "session", "sessionid", "sid", "secret", "signature", "sig", "otp", "jwt", "Authorization", "cookie", "phone"]) {
      assert.equal(maskValue(name, "visible"), "[disembunyikan]", name);
    }
    for (const name of ["page", "sort", "q", "utm_source", "currency", "value", "id", "tid", "order_id"]) assert.equal(maskValue(name, "visible"), "visible", name);
    assert.equal(isSensitiveName("X-Token"), true);
  });

  test("values that look secret hide themselves whatever their name: e-mail addresses, JWTs, long opaque tokens", () => {
    assert.equal(maskValue("q", "budi@example.com"), "[disembunyikan]");
    assert.equal(maskValue("q", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln"), "[disembunyikan]");
    assert.equal(maskValue("q", "a".repeat(32)), "[disembunyikan]");
    assert.equal(maskValue("q", "123e4567-e89b-12d3-a456-426614174000"), "123e4567-e89b-12d3-a456-426614174000", "a UUID is an id, not a secret");
    assert.equal(maskValue("q", "sepatu lari murah"), "sepatu lari murah");
    assert.equal(maskValue("q", ""), "");
  });

  test("long values are cut", () => {
    const masked = maskValue("q", "kata ".repeat(100));
    assert.ok(masked.length <= 200 && masked.endsWith("…"));
  });

  test("a URL loses its fragment and credentials, and its sensitive query values are masked in place", () => {
    const described = describeUrl("https://u:p@x.example/a/b?page=2&token=abc&Email=a%40b.co&q=halo+dunia#top");
    assert.equal(described.url, "https://x.example/a/b?page=2&token=[disembunyikan]&Email=[disembunyikan]&q=halo%20dunia");
    assert.equal(described.host, "x.example");
    assert.equal(described.path, "/a/b");
    assert.equal(JSON.stringify(described).includes("abc"), false);
    assert.equal(JSON.stringify(described).includes("u:p"), false);
  });

  test("opaque tokens and e-mail addresses in the path are masked", () => {
    assert.equal(describeUrl(`https://x.example/reset/${"Ab1".repeat(12)}/confirm`).path, "/reset/[disembunyikan]/confirm");
    assert.equal(describeUrl("https://x.example/u/budi%40example.com").path, "/u/[disembunyikan]");
    assert.equal(describeUrl("https://x.example/orders/1042").path, "/orders/1042");
  });

  test("not http(s) is null; a URL with many parameters is bounded", () => {
    assert.equal(describeUrl("data:text/plain,x"), null);
    assert.equal(describeUrl("nope"), null);
    const many = describeUrl(`https://x.example/?${Array.from({ length: 60 }, (_, index) => `p${index}=1`).join("&")}`);
    assert.ok(many.url.endsWith("&…"));
    assert.ok(many.url.length <= 600);
  });

  test("stripQuery keeps origin and path only", () => {
    assert.equal(stripQuery("https://shop.example/cart?email=a@b.co#x"), "https://shop.example/cart");
    assert.equal(stripQuery("/relative?x=1"), "/relative");
  });
});
