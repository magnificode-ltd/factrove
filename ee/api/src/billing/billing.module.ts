import { Global, Module } from "@nestjs/common";
import type { CreateApiAppOptions } from "@factrove/api/dist/create-app.js";
import { MailModule } from "@factrove/api/dist/mail/mail.module.js";
import { BILLING_ALERT_EMAIL, BillingAlerts, readAlertEmail } from "./alerts.js";
import { CLOCK, SystemClock } from "./clock.js";
import { PlanEntitlements } from "./plan-entitlements.js";

// Global so the core EntitlementsModule, which builds PlanEntitlements, can inject CLOCK.
@Global()
@Module({
  imports: [MailModule],
  providers: [
    { provide: CLOCK, useClass: SystemClock },
    { provide: BILLING_ALERT_EMAIL, useFactory: () => readAlertEmail((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}) },
    BillingAlerts,
  ],
  exports: [CLOCK, BillingAlerts],
})
export class BillingModule {}

// Core binds ENTITLEMENTS to PlanEntitlements through its entitlements option.
export const billingApiOptions: CreateApiAppOptions = {
  imports: [BillingModule],
  entitlements: PlanEntitlements,
};
