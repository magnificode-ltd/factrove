import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { ServicesModule } from "../services/services.module.js";
import { ArtifactsController } from "./artifacts.controller.js";
import { ContextController } from "./context.controller.js";
import { EntitlementsController } from "./entitlements.controller.js";
import { OnboardingController } from "./onboarding.controller.js";
import { OrganizationController } from "./organization.controller.js";
import { OrganizationSettingsController } from "./organization-settings.controller.js";
import { ProjectsController } from "./projects.controller.js";
import { PublicArtifactsController } from "./public-artifacts.controller.js";

@Module({
  imports: [ServicesModule, AuthModule],
  controllers: [
    ContextController,
    EntitlementsController,
    ArtifactsController,
    OnboardingController,
    OrganizationController,
    OrganizationSettingsController,
    ProjectsController,
    PublicArtifactsController,
  ],
  exports: [ServicesModule],
})
export class ApiModule {}
