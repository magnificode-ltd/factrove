import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { EmailSender } from "@factrove/api/dist/mail/email-sender.js";
import type { BillingAlerts } from "../src/billing/alerts.js";
import type { BillingService } from "../src/billing/billing.service.js";
import type { Clock } from "../src/billing/clock.js";
import type { LifecycleConfig } from "../src/billing/lifecycle-config.js";
import { LifecycleJob } from "../src/billing/lifecycle.job.js";
import type { OrgPurge } from "../src/billing/purge-port.js";
import type { BillingReconciliation } from "../src/billing/reconciliation.js";

const config: LifecycleConfig = {
  enabled: true,
  purgeLive: false,
  purgeMaxOrganizations: 5,
  billingUrl: "https://app.example.com/billing",
  runBudgetMs: 1000,
};

function fakePrisma(lock: boolean, consumeBudget?: () => void): PrismaService {
  const service = {
    async $transaction<T>(callback: (tx: unknown) => Promise<T>): Promise<T> {
      return callback(service);
    },
    async $queryRaw<T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T> {
      void values;
      const sql = strings.join("");
      if (sql.includes("pg_try_advisory_xact_lock")) {
        return [{ locked: lock }] as unknown as T;
      }
      if (sql.includes("pg_backend_pid")) {
        return [{ pid: 42 }] as unknown as T;
      }
      return [{ held: lock }] as unknown as T;
    },
    billingGrantRun: {
      findFirst: async () => {
        consumeBudget?.();
        return { ranAt: new Date("2026-01-01T00:00:00Z") };
      },
    },
    organization: {
      findMany: async () => [],
    },
  };
  return service as unknown as PrismaService;
}

function jobDependencies() {
  const reconciliation = {
    expireCheckouts: vi.fn(async () => ({ checked: 0, repaired: 1, failed: 0, truncated: false })),
    reconcileSubscriptions: vi.fn(async () => ({ checked: 0, repaired: 0, failed: 0, truncated: false })),
    checkUnprocessed: vi.fn(async () => 0),
  } as unknown as BillingReconciliation;
  const billing = {
    processPendingEvents: vi.fn(async () => 0),
  } as unknown as BillingService;
  return { reconciliation, billing };
}

function makeJob(prisma: PrismaService, reconciliation: BillingReconciliation, billing: BillingService): LifecycleJob {
  return new LifecycleJob(
    prisma,
    { now: () => new Date("2026-01-16T02:00:00Z") } as unknown as Clock,
    { async send() {} } as unknown as EmailSender,
    { async send() { return true; } } as unknown as BillingAlerts,
    {} as unknown as OrgPurge,
    config,
    reconciliation,
    billing,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LifecycleJob checkout expiry", () => {
  it("runs checkout expiry before notices can exhaust the remaining budget", async () => {
    const start = 1_000_000;
    let currentTime = start;
    vi.spyOn(Date, "now").mockImplementation(() => currentTime);
    const { reconciliation, billing } = jobDependencies();
    const prisma = fakePrisma(true, () => {
      currentTime = start + config.runBudgetMs + 1;
    });
    const job = makeJob(prisma, reconciliation, billing);

    const summary = await job.run();

    expect(reconciliation.expireCheckouts).toHaveBeenCalledTimes(1);
    expect(reconciliation.expireCheckouts).toHaveBeenCalledWith({
      deadline: start + Math.floor(config.runBudgetMs / 2),
    });
    expect(summary.reconciliationRepaired).toBe(1);
    expect(summary.budgetExceeded).toBe(true);
    expect(billing.processPendingEvents).not.toHaveBeenCalled();
    expect(reconciliation.reconcileSubscriptions).not.toHaveBeenCalled();
  });

  it("runs only checkout expiry under the lifecycle lock", async () => {
    const start = 2_000_000;
    vi.spyOn(Date, "now").mockReturnValue(start);
    const { reconciliation, billing } = jobDependencies();
    const job = makeJob(fakePrisma(true), reconciliation, billing);

    const summary = await job.runExpiry();

    expect(summary.ran).toBe(true);
    expect(reconciliation.expireCheckouts).toHaveBeenCalledWith({
      deadline: start + Math.floor(config.runBudgetMs / 2),
    });
    expect(billing.processPendingEvents).not.toHaveBeenCalled();
    expect(reconciliation.reconcileSubscriptions).not.toHaveBeenCalled();
  });

  it("does not run checkout expiry while the lifecycle advisory lock is held", async () => {
    const { reconciliation, billing } = jobDependencies();
    const job = makeJob(fakePrisma(false), reconciliation, billing);

    const summary = await job.runExpiry();

    expect(summary.ran).toBe(false);
    expect(reconciliation.expireCheckouts).not.toHaveBeenCalled();
  });
});
