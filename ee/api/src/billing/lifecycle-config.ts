export const LIFECYCLE_CONFIG = Symbol("BILLING_LIFECYCLE_CONFIG");

export type LifecycleConfig = {
  enabled: boolean;
  purgeLive: boolean;
  purgeMaxOrganizations: number;
  billingUrl: string;
  // A run stops starting new work after this long, well inside the lock transaction timeout.
  runBudgetMs: number;
};

export const DEFAULT_PURGE_MAX_ORGANIZATIONS = 5;
export const RUN_BUDGET_MS = 20 * 60 * 1000;

export function readLifecycleConfig(
  env: Record<string, string | undefined>,
  webOrigin: string,
): LifecycleConfig {
  const enabled = env.BILLING_JOB_ENABLED?.trim() === "true";
  const purgeLive = env.BILLING_PURGE_LIVE?.trim() === "true";

  const parsedMax = Number(env.BILLING_PURGE_MAX_ORGS?.trim());
  const purgeMaxOrganizations =
    Number.isSafeInteger(parsedMax) && parsedMax >= 1 && parsedMax <= 1000
      ? parsedMax
      : DEFAULT_PURGE_MAX_ORGANIZATIONS;

  const billingUrl = webOrigin.replace(/\/+$/, "") + "/billing";

  return { enabled, purgeLive, purgeMaxOrganizations, billingUrl, runBudgetMs: RUN_BUDGET_MS };
}
