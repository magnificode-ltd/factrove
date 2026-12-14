import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, Inject, Req } from "@nestjs/common";
import { entitlementsSchema, type EntitlementsResponse } from "@factrove/contracts";
import { ActorService } from "../auth/actor.service.js";
import { ENTITLEMENTS, type Entitlements } from "../entitlements/entitlements.js";

type HeaderRequest = {
  headers: IncomingHttpHeaders;
};

@Controller()
export class EntitlementsController {
  constructor(
    @Inject(ActorService) private readonly actors: ActorService,
    @Inject(ENTITLEMENTS) private readonly entitlements: Entitlements,
  ) {}

  @Get("entitlements")
  async getEntitlements(@Req() request: HeaderRequest): Promise<EntitlementsResponse> {
    const actor = await this.actors.requireCurrentOrganization(request);
    return entitlementsSchema.parse(await this.entitlements.get(actor.organization.id));
  }
}
