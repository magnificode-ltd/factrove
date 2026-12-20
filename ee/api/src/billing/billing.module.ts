import { Global, Logger, Module } from "@nestjs/common";
import type { CreateApiAppOptions } from "@factrove/api/dist/create-app.js";
import { AuthModule } from "@factrove/api/dist/auth/auth.module.js";
import { MailModule } from "@factrove/api/dist/mail/mail.module.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { ServicesModule } from "@factrove/api/dist/services/services.module.js";
import { BILLING_ALERT_EMAIL, BillingAlerts, readAlertEmail } from "./alerts.js";
import { BillingController } from "./billing.controller.js";
import { BillingWebhookController } from "./webhook.js";
import { BillingService } from "./billing.service.js";
import { BillingEventDrainer } from "./event-drainer.js";
import { BillingReconciliation } from "./reconciliation.js";
import { CLOCK, SystemClock } from "./clock.js";
import { LIFECYCLE_CONFIG, readLifecycleConfig } from "./lifecycle-config.js";
import { LifecycleJob } from "./lifecycle.job.js";
import { LifecycleScheduler } from "./lifecycle.scheduler.js";
import { PlanEntitlements } from "./plan-entitlements.js";
import { BILLING_PROVIDER } from "./provider/billing-provider.js";
import { PaddleProvider, readPaddleConfig } from "./provider/paddle/paddle.provider.js";
import { CoreOrgPurge, ORG_PURGE } from "./purge-port.js";

type EnvLike = Record<string, string | undefined>;
const readEnv = (): EnvLike => (globalThis as { process?: { env: EnvLike } }).process?.env ?? {};

// Global so the core EntitlementsModule, which builds PlanEntitlements, can inject CLOCK.
@Global()
@Module({
  imports: [AuthModule, MailModule, ServicesModule],
  controllers: [BillingController, BillingWebhookController],
  providers: [
    {
      provide: BILLING_PROVIDER,
      useFactory: async () => {
        const config = readPaddleConfig(readEnv());
        if (config === null) {
          return null;
        }
        const provider = new PaddleProvider(config);
        await provider.loadCatalog();
        return provider;
      },
    },
    BillingService,
    BillingEventDrainer,
    BillingReconciliation,
    { provide: CLOCK, useClass: SystemClock },
    { provide: BILLING_ALERT_EMAIL, useFactory: () => readAlertEmail(readEnv()) },
    {
      provide: LIFECYCLE_CONFIG,
      useFactory: (config: ApiConfig) => {
        const lifecycle = readLifecycleConfig(readEnv(), config.webOrigin);
        if (lifecycle.enabled && config.emailTransport === "log") {
          // The log transport reports success without delivering anything, so notices would be recorded unsent.
          new Logger("BillingModule").warn("The lifecycle job is off: set a real mail transport to turn it on.");
          return { ...lifecycle, enabled: false };
        }
        return lifecycle;
      },
      inject: [API_CONFIG],
    },
    CoreOrgPurge,
    { provide: ORG_PURGE, useExisting: CoreOrgPurge },
    BillingAlerts,
    LifecycleJob,
    LifecycleScheduler,
  ],
  exports: [CLOCK, BillingAlerts],
})
export class BillingModule {}

// Core binds ENTITLEMENTS to PlanEntitlements through its entitlements option.
export const billingApiOptions: CreateApiAppOptions = {
  imports: [BillingModule],
  entitlements: PlanEntitlements,
  rawBodyPaths: ["/api/v1/billing/webhooks/paddle"],
};
