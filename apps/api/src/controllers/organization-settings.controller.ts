import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, Inject, Patch, Query, Req } from "@nestjs/common";
import {
  organizationSettingsPreviewSchema,
  organizationSettingsSchema,
  updateOrganizationSettingsResponseSchema,
  type OrganizationSettings,
  type OrganizationSettingsPreview,
  type UpdateOrganizationSettingsResponse,
} from "@factrove/contracts";
import { OrganizationSettingsService } from "../services/organization-settings.service.js";
import { jsonBody } from "./json-body.js";

type JsonRequest = {
  headers: IncomingHttpHeaders;
  body?: unknown;
};

@Controller("organization/settings")
export class OrganizationSettingsController {
  constructor(
    @Inject(OrganizationSettingsService) private readonly settings: OrganizationSettingsService,
  ) {}

  @Get()
  async read(@Req() request: JsonRequest): Promise<OrganizationSettings> {
    return organizationSettingsSchema.parse(await this.settings.read(request));
  }

  // Writes nothing. The query names the proposed settings.
  @Get("preview")
  async preview(
    @Req() request: JsonRequest,
    @Query("apiKeyMaxExpiresIn") apiKeyMaxExpiresIn?: string,
  ): Promise<OrganizationSettingsPreview> {
    return organizationSettingsPreviewSchema.parse(await this.settings.preview(request, { apiKeyMaxExpiresIn }));
  }

  @Patch()
  async update(@Req() request: JsonRequest): Promise<UpdateOrganizationSettingsResponse> {
    return updateOrganizationSettingsResponseSchema.parse(await this.settings.update(request, jsonBody(request)));
  }
}
