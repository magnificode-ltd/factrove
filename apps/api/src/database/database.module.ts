import { Global, Module } from "@nestjs/common";
import { PrismaService } from "./prisma.service.js";
import { ArtifactsRepository } from "./repositories/artifacts.repository.js";
import { OrganizationsRepository } from "./repositories/organizations.repository.js";
import { ProjectsRepository } from "./repositories/projects.repository.js";

@Global()
@Module({
  providers: [PrismaService, ArtifactsRepository, OrganizationsRepository, ProjectsRepository],
  exports: [PrismaService, ArtifactsRepository, OrganizationsRepository, ProjectsRepository],
})
export class DatabaseModule {}
