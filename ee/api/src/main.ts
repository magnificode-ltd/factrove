// Entry for FACTROVE_EE=true. It starts the same API as apps/api/src/main.ts, adds BillingModule and
// binds ENTITLEMENTS to PlanEntitlements.
// @factrove/api, @nestjs/common and reflect-metadata are not listed in ee/api/package.json.
// In the image they resolve from the API root, so ee and core share one copy of each (see Dockerfile).
import "reflect-metadata";
import { startApi } from "@factrove/api/dist/create-app.js";
import { billingApiOptions } from "./billing/billing.module.js";

startApi(billingApiOptions);
