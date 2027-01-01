import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, HttpCode, Inject, Post, Req } from "@nestjs/common";
import {
  createOrganizationResponseSchema,
  onboardingStatusSchema,
  type CreateOrganizationResponse,
  type OnboardingStatus,
} from "@factrove/contracts";
import { CreateFirstOrganizationService } from "../auth/create-first-organization.js";
import { jsonBody } from "./json-body.js";

type JsonRequest = {
  headers: IncomingHttpHeaders;
  body?: unknown;
};

@Controller("onboarding")
export class OnboardingController {
  constructor(@Inject(CreateFirstOrganizationService) private readonly organizations: CreateFirstOrganizationService) {}

  @Get()
  async status(@Req() request: JsonRequest): Promise<OnboardingStatus> {
    return onboardingStatusSchema.parse(await this.organizations.status(request));
  }

  @Post("join")
  @HttpCode(201)
  async join(@Req() request: JsonRequest): Promise<CreateOrganizationResponse> {
    return createOrganizationResponseSchema.parse(await this.organizations.join(request));
  }

  @Post("organization")
  @HttpCode(201)
  async create(@Req() request: JsonRequest): Promise<CreateOrganizationResponse> {
    const created = await this.organizations.create(request, () => jsonBody(request));
    return createOrganizationResponseSchema.parse(created);
  }
}
