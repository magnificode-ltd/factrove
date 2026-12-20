import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { BillingService } from "./billing.service.js";
import { BILLING_PROVIDER, type BillingProvider } from "./provider/billing-provider.js";

export const EVENT_DRAIN_INTERVAL_MS = 15_000;

@Injectable()
export class BillingEventDrainer implements OnModuleInit, OnModuleDestroy {
  private timer: (ReturnType<typeof globalThis.setInterval> & { unref?: () => void }) | undefined;
  private readonly logger = new Logger("BillingEventDrainer");

  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null = null,
  ) {}

  onModuleInit(): void {
    if (this.provider === null) {
      return;
    }
    this.timer = globalThis.setInterval(() => {
      void this.billing.processPendingEvents().catch(() => {
        this.logger.warn("Periodic billing event drain failed.");
      });
    }, EVENT_DRAIN_INTERVAL_MS) as ReturnType<typeof globalThis.setInterval> & { unref?: () => void };
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) {
      globalThis.clearInterval(this.timer);
    }
  }
}
