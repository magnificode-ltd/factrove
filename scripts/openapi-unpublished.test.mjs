import assert from "node:assert/strict";
import { test } from "node:test";
import { buildOpenApiDocument } from "../packages/contracts/dist/openapi.js";

const doc = buildOpenApiDocument();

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

test("unpublished billing schemas are absent from the OpenAPI reference", () => {
  const unpublishedSchemaNames = [
    "BillingSubscriptionResponse",
    "BillingPayTransactionResponse",
    "OfferedPlansResponse",
    "CheckoutConfigResponse",
    "CreateCheckoutSessionRequest",
    "BillingRedirectResponse",
    "PlanChangePreviewRequest",
    "PlanChangePreviewResponse",
    "ChangeSubscriptionRequest",
    "ChangeSubscriptionResponse"
  ];
  for (const name of unpublishedSchemaNames) {
    assert.equal(Object.hasOwn(doc.components.schemas, name), false, `${name} must not appear in components.schemas`);
  }
});
