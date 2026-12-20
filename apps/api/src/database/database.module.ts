import { Global, Module } from "@nestjs/common";
import { PrismaService } from "./prisma.service.js";
import { ArtifactsRepository } from "./repositories/artifacts.repository.js";
import { FoldersRepository } from "./repositories/folders.repository.js";
import { OrganizationsRepository } from "./repositories/organizations.repository.js";

@Global()
@Module({
  providers: [PrismaService, ArtifactsRepository, FoldersRepository, OrganizationsRepository],
  exports: [PrismaService, ArtifactsRepository, FoldersRepository, OrganizationsRepository],
})
export class DatabaseModule {}
