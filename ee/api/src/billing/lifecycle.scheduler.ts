import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";

import { LIFECYCLE_CONFIG, type LifecycleConfig } from "./lifecycle-config.js";
import { LifecycleJob } from "./lifecycle.job.js";

export const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;
export const EXPIRY_INTERVAL_MS = 60 * 60 * 1000;
export const RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RUN_INTERVAL_TICKS = RUN_INTERVAL_MS / EXPIRY_INTERVAL_MS;

@Injectable()
export class LifecycleScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private interval: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private ticksSinceRun = 0;
  private readonly logger = new Logger("LifecycleScheduler");

  constructor(
    @Inject(LIFECYCLE_CONFIG) private readonly config: LifecycleConfig,
    @Inject(LifecycleJob) private readonly job: LifecycleJob,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.enabled) {
      this.logger.log("Hourly checkout expiry and daily lifecycle job are off.");
      return;
    }
    this.timer = setTimeout(() => {
      void this.tick();
      this.interval = setInterval(() => {
        void this.hourlyTick();
      }, EXPIRY_INTERVAL_MS);
      unref(this.interval);
    }, FIRST_RUN_DELAY_MS);
    unref(this.timer);
    this.logger.log("Hourly checkout expiry and daily lifecycle job are on.");
  }

  onApplicationShutdown(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.job.run();
    } catch {
      this.logger.error("Daily lifecycle job failed.");
    } finally {
      this.running = false;
    }
  }

  async expiryTick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.job.runExpiry();
    } catch {
      this.logger.error("Checkout expiry failed.");
    } finally {
      this.running = false;
    }
  }

  private async hourlyTick(): Promise<void> {
    if (this.running) return;
    this.ticksSinceRun += 1;
    if (this.ticksSinceRun >= RUN_INTERVAL_TICKS) {
      this.ticksSinceRun = 0;
      await this.tick();
      return;
    }
    await this.expiryTick();
  }
}

function unref(handle: unknown): void {
  (handle as { unref?: () => void }).unref?.();
}
