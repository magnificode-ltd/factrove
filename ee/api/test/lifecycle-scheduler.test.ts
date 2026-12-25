import { afterEach, describe, expect, it, vi } from "vitest";
import type { LifecycleConfig } from "../src/billing/lifecycle-config.js";
import type { LifecycleJob } from "../src/billing/lifecycle.job.js";
import {
  EXPIRY_INTERVAL_MS,
  FIRST_RUN_DELAY_MS,
  LifecycleScheduler,
} from "../src/billing/lifecycle.scheduler.js";

const config: LifecycleConfig = {
  enabled: true,
  purgeLive: false,
  purgeMaxOrganizations: 5,
  billingUrl: "https://app.example.com/billing",
  runBudgetMs: 20 * 60 * 1000,
};

let scheduler: LifecycleScheduler | undefined;

afterEach(() => {
  scheduler?.onApplicationShutdown();
  scheduler = undefined;
  vi.useRealTimers();
});

describe("LifecycleScheduler checkout expiry cadence", () => {
  it("does not schedule checkout expiry when the lifecycle job is disabled", async () => {
    vi.useFakeTimers();
    const job = {
      run: vi.fn(async () => {}),
      runExpiry: vi.fn(async () => {}),
    } as unknown as LifecycleJob;
    scheduler = new LifecycleScheduler({ ...config, enabled: false }, job);
    scheduler.onApplicationBootstrap();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(EXPIRY_INTERVAL_MS * 2);
    expect(job.run).not.toHaveBeenCalled();
    expect(job.runExpiry).not.toHaveBeenCalled();
  });

  it("runs checkout expiry hourly while the full lifecycle job stays daily", async () => {
    vi.useFakeTimers();
    const job = {
      run: vi.fn(async () => {}),
      runExpiry: vi.fn(async () => {}),
    } as unknown as LifecycleJob;
    scheduler = new LifecycleScheduler(config, job);
    scheduler.onApplicationBootstrap();

    await vi.advanceTimersByTimeAsync(FIRST_RUN_DELAY_MS);
    expect(job.run).toHaveBeenCalledTimes(1);

    for (let hour = 1; hour < 24; hour += 1) {
      await vi.advanceTimersByTimeAsync(EXPIRY_INTERVAL_MS);
      expect(job.runExpiry).toHaveBeenCalledTimes(hour);
      expect(job.run).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(EXPIRY_INTERVAL_MS);
    expect(job.runExpiry).toHaveBeenCalledTimes(23);
    expect(job.run).toHaveBeenCalledTimes(2);
  });
});
