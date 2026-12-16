import { describe, expect, it } from "vitest";

import { readLifecycleConfig } from "../src/billing/lifecycle-config.js";

describe("readLifecycleConfig", () => {
  it("uses defaults for an empty env", () => {
    expect(readLifecycleConfig({}, "https://app.example.com/")).toEqual({
      enabled: false,
      purgeLive: false,
      purgeMaxOrganizations: 5,
      billingUrl: "https://app.example.com/billing",
      runBudgetMs: 20 * 60 * 1000,
    });
  });

  it("enables only for exactly true", () => {
    expect(readLifecycleConfig({ BILLING_JOB_ENABLED: "true" }, "https://app.example.com/").enabled).toBe(true);
    expect(readLifecycleConfig({ BILLING_JOB_ENABLED: "TRUE" }, "https://app.example.com/").enabled).toBe(false);
    expect(readLifecycleConfig({ BILLING_JOB_ENABLED: "1" }, "https://app.example.com/").enabled).toBe(false);
    expect(readLifecycleConfig({ BILLING_JOB_ENABLED: "yes" }, "https://app.example.com/").enabled).toBe(false);
  });

  it("purgeLive only for exactly true after trim", () => {
    expect(readLifecycleConfig({ BILLING_PURGE_LIVE: "true" }, "https://app.example.com/").purgeLive).toBe(true);
    expect(readLifecycleConfig({ BILLING_PURGE_LIVE: " true " }, "https://app.example.com/").purgeLive).toBe(true);
    expect(readLifecycleConfig({ BILLING_PURGE_LIVE: "TRUE" }, "https://app.example.com/").purgeLive).toBe(false);
    expect(readLifecycleConfig({ BILLING_PURGE_LIVE: "1" }, "https://app.example.com/").purgeLive).toBe(false);
  });

  it("parses purgeMaxOrganizations within bounds", () => {
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "12" }, "https://app.example.com/").purgeMaxOrganizations).toBe(12);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "0" }, "https://app.example.com/").purgeMaxOrganizations).toBe(5);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "1001" }, "https://app.example.com/").purgeMaxOrganizations).toBe(5);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "abc" }, "https://app.example.com/").purgeMaxOrganizations).toBe(5);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "1.5" }, "https://app.example.com/").purgeMaxOrganizations).toBe(5);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "" }, "https://app.example.com/").purgeMaxOrganizations).toBe(5);
    expect(readLifecycleConfig({ BILLING_PURGE_MAX_ORGS: "1000" }, "https://app.example.com/").purgeMaxOrganizations).toBe(1000);
  });

  it("strips trailing slashes from webOrigin when building billingUrl", () => {
    expect(readLifecycleConfig({}, "http://localhost:3000///").billingUrl).toBe("http://localhost:3000/billing");
  });
});
