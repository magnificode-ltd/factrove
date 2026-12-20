import { Controller, HttpCode, Inject, Logger, Post, Req } from "@nestjs/common";
import { ApiErrorException, type ApiErrorCode } from "@factrove/api/dist/services/api-error.js";
import { BillingService } from "./billing.service.js";
import { BILLING_PROVIDER, type BillingProvider, WebhookRejected } from "./provider/billing-provider.js";

type WebhookRequest = {
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type WebhookErrorCode = ApiErrorCode | "BILLING_NOT_CONFIGURED";

const NOT_CONFIGURED_MESSAGE = "Billing is not configured.";
const REJECTED_MESSAGE = "Webhook rejected.";
const PROCESSING_FAILED_MESSAGE = "Webhook processing failed.";
const logger = new Logger("BillingWebhookController");

function webhookError(status: number, code: WebhookErrorCode, message: string): ApiErrorException {
  return new ApiErrorException(status, code as ApiErrorCode, message);
}

function rawBytes(request: WebhookRequest): Uint8Array | null {
  return request.body instanceof Uint8Array ? request.body : null;
}

function decodedPayload(rawBody: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return null;
  }
}

@Controller()
export class BillingWebhookController {
  constructor(
    @Inject(BILLING_PROVIDER) private readonly provider: BillingProvider | null,
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  @Post("billing/webhooks/paddle")
  @HttpCode(200)
  async receive(@Req() request: WebhookRequest): Promise<unknown> {
    if (this.provider === null) {
      throw webhookError(404, "BILLING_NOT_CONFIGURED", NOT_CONFIGURED_MESSAGE);
    }
    const rawBody = rawBytes(request);
    if (rawBody === null) {
      throw webhookError(401, "UNAUTHENTICATED", REJECTED_MESSAGE);
    }
    let envelope;
    try {
      envelope = await this.provider.verifyWebhookEnvelope(rawBody, request.headers);
    } catch (error) {
      if (error instanceof WebhookRejected) {
        throw webhookError(401, "UNAUTHENTICATED", REJECTED_MESSAGE);
      }
      throw error;
    }
    try {
      await this.billing.enqueueEvent(this.provider.name, {
        eventId: envelope.eventId,
        type: envelope.type,
        payload: decodedPayload(rawBody),
      });
    } catch {
      throw webhookError(500, "INTERNAL_ERROR", PROCESSING_FAILED_MESSAGE);
    }
    globalThis.setTimeout(() => {
      void this.billing.processPendingEvents().catch(() => {
        logger.warn("Webhook event processing failed for " + envelope.eventId + ".");
      });
    }, 0);
    return {};
  }
}
