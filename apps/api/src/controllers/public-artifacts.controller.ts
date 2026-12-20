import type { IncomingHttpHeaders } from "node:http";
import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, StreamableFile } from "@nestjs/common";
import {
  contentFormatSchema,
  publicArtifactEnvelopeSchema,
  publicUnlockEnvelopeSchema,
  SHARE_GRANT_HEADER,
  type ContentFormat,
  type PublicArtifactEnvelope,
  type PublicUnlockEnvelope,
} from "@factrove/contracts";
import { readAssignedClientIp } from "../auth/client-ip.js";
import { ArtifactsService } from "../services/artifacts.service.js";
import { ApiErrorException } from "../services/api-error.js";
import { jsonBody } from "./json-body.js";
import { sendOpenedContent } from "./stream-html.js";

type HeaderResponse = {
  setHeader(name: string, value: string): void;
};

type HeaderRequest = {
  headers: IncomingHttpHeaders;
};

type JsonRequest = HeaderRequest & {
  body?: unknown;
};

// Anonymous HTML for an explicit public share. Unknown, unshared, and revoked tokens are the same 404.
// A password-protected share answers a matching token with 401 PASSWORD_REQUIRED until the visitor
// presents an unlock grant in the x-factrove-share-grant header.
@Controller("public/artifacts")
export class PublicArtifactsController {
  constructor(@Inject(ArtifactsService) private readonly artifacts: ArtifactsService) {}

  @Get(":id/:token/content")
  async content(
    @Req() request: HeaderRequest,
    @Param("id") id: string,
    @Param("token") token: string,
    @Query("ticket") ticket: unknown,
    @Query("format") format: unknown,
    @Query("presentation") presentation: unknown,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<StreamableFile> {
    const opened = await this.artifacts.openPublicContent(
      id,
      token,
      readAssignedClientIp(request.headers),
      ticket,
      parseContentFormat(format),
    );
    return sendOpenedContent(response, opened, this.artifacts.framingOrigins(), presentation === "viewer");
  }

  @Get(":id/:token")
  async detail(
    @Req() request: HeaderRequest,
    @Param("id") id: string,
    @Param("token") token: string,
  ): Promise<PublicArtifactEnvelope> {
    const artifact = await this.artifacts.openPublic(
      id,
      token,
      readAssignedClientIp(request.headers),
      request.headers[SHARE_GRANT_HEADER],
    );
    return publicArtifactEnvelopeSchema.parse({ artifact });
  }

  @Post(":id/:token/unlock")
  @HttpCode(200)
  async unlock(
    @Req() request: JsonRequest,
    @Param("id") id: string,
    @Param("token") token: string,
  ): Promise<PublicUnlockEnvelope> {
    const unlocked = await this.artifacts.unlockPublic(
      id,
      token,
      readAssignedClientIp(request.headers),
      () => jsonBody(request),
    );
    return publicUnlockEnvelopeSchema.parse(unlocked);
  }
}

function parseContentFormat(value: unknown): ContentFormat | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = contentFormatSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiErrorException(400, "INVALID_REQUEST", "format must be html or markdown.");
  }
  return parsed.data;
}
