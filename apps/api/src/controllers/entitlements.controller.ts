import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, Inject, Req } from "@nestjs/common";
import type { EntitlementsResponse } from "@factrove/contracts";
import { ActorService } from "../auth/actor.service.js";

type HeaderRequest = {
  headers: IncomingHttpHeaders;
};

@Controller()
export class EntitlementsController {
  constructor(@Inject(ActorService) private readonly actors: ActorService) {}

  @Get("entitlements")
  async getEntitlements(@Req() request: HeaderRequest): Promise<EntitlementsResponse> {
    const actor = await this.actors.requireOrganizationActor(request);
    const access = await this.actors.organizationAccess(actor.organization.id);
    if (access.banner?.memberText === undefined) {
      return access;
    }
    const { memberText, ...banner } = access.banner;
    const owner = await this.actors.isOwner(actor.membershipId);
    return { ...access, banner: owner ? banner : { text: memberText } };
  }
}
