import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const doc = JSON.parse(readFileSync(new URL("../docs/api-reference/openapi.json", import.meta.url), "utf8"));

test("unpublished billing routes are absent from the OpenAPI reference", () => {
  for (const path of Object.keys(doc.paths)) {
    assert.doesNotMatch(path, /^\/api\/v1\/billing/);
  }
  for (const name of Object.keys(doc.components.schemas)) {
    assert.doesNotMatch(name, /^Billing/);
  }
  const tagNames = doc.tags.map((tag) => tag.name);
  assert.equal(tagNames.includes("Billing"), false);
});
