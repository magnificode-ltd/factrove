import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, Inject, Req } from "@nestjs/common";
import {
  contextEnvelopeSchema,
  healthEnvelopeSchema,
  signInOptionsSchema,
  type ContextEnvelope,
  type HealthEnvelope,
  type SignInOptions,
} from "@factrove/contracts";
import { ActorService } from "../auth/actor.service.js";
import { CreateFirstOrganizationService } from "../auth/create-first-organization.js";
import { API_CONFIG, automaticJoinEnabled, type ApiConfig } from "../services/api-config.js";

type HeaderRequest = {
  headers: IncomingHttpHeaders;
};

@Controller()
export class ContextController {
  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CreateFirstOrganizationService) private readonly organizations: CreateFirstOrganizationService,
  ) {}

  @Get("health")
  health(): HealthEnvelope {
    return healthEnvelopeSchema.parse({ status: "ok" });
  }

  // Public. The web app asks before sign-in which methods to offer.
  @Get("sign-in-options")
  async signInOptions(): Promise<SignInOptions> {
    return signInOptionsSchema.parse({
      google: this.config.google !== null,
      password: this.config.passwordSignIn !== false,
      automaticJoin: automaticJoinEnabled(this.config),
      // The methods come from configuration, so they are still answered when the database is not.
      organizationCreation: await this.organizations.creationOpen().catch(() => true),
    });
  }

  @Get("context")
  async context(@Req() request: HeaderRequest): Promise<ContextEnvelope> {
    const actor = await this.actors.requireCurrentOrganization(request);
    return contextEnvelopeSchema.parse({ user: actor.user, organization: actor.organization });
  }
}
