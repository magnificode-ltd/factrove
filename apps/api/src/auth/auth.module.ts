import { Module } from "@nestjs/common";
import { MailModule } from "../mail/mail.module.js";
import { ActorService } from "./actor.service.js";
import { ApiKeyRateLimiter } from "./api-key-rate-limit.js";
import { AuthService } from "./auth.service.js";
import { CreateFirstOrganizationService } from "./create-first-organization.js";
import { OrganizationJoinService } from "./organization-join.service.js";

@Module({
  imports: [MailModule],
  providers: [AuthService, ApiKeyRateLimiter, ActorService, CreateFirstOrganizationService, OrganizationJoinService],
  exports: [AuthService, ActorService, CreateFirstOrganizationService, OrganizationJoinService],
})
export class AuthModule {}
