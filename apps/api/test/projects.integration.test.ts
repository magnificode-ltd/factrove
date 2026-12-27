import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  PROJECT_CONFLICT_MESSAGE,
  PROJECT_NAME_MESSAGE,
  PROJECT_NOT_FOUND_MESSAGE,
  PROJECT_REPOSITORY_ID_MESSAGE,
  PROJECT_REPOSITORY_PAIR_MESSAGE,
  PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE,
  UPDATE_PROJECT_REQUEST_MESSAGE,
  apiErrorSchema,
  artifactEnvelopeSchema,
  artifactListEnvelopeSchema,
  projectEnvelopeSchema,
  projectListEnvelopeSchema,
} from "@factrove/contracts";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { ArtifactsRepository } from "../src/database/repositories/artifacts.repository.js";
import { ProjectsRepository } from "../src/database/repositories/projects.repository.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { purgeOrganizationContent } from "../src/organizations/purge.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, type BlobStore } from "../src/storage/blob-store.js";
import {
  createUserWithApiKey,
  signUpInOrganization,
  signUpWithApiKey,
  TEST_AUTH_SECRET,
  type SignedInUser,
} from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
const mcpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: "http://localhost:3000",
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: "http://localhost:3000",
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: [],
  shareTokenKey: null,
  turnstileSecret: null,
  mcpEnabled: true,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  emailLogFullLinks: false,
  brevoApiKey: null,
  smtp: null,
};

class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();

  async put(input: { objectKey: string; body: Uint8Array; contentType: string }): Promise<void> {
    this.objects.set(input.objectKey, Uint8Array.from(input.body));
  }

  async get(objectKey: string): Promise<{ body: AsyncIterable<Uint8Array> }> {
    const stored = this.objects.get(objectKey);
    if (!stored) {
      throw new BlobNotFoundError(objectKey);
    }
    return {
      body: (async function* stream() {
        yield stored;
      })(),
    };
  }

  async delete(objectKey: string): Promise<void> {
    this.objects.delete(objectKey);
  }
}

type JsonResponse = {
  response: Response;
  body: unknown;
};

describe("organization projects", () => {
  const store = new MemoryBlobStore();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let prisma: PrismaService;
  let owner: SignedInUser;
  let other: SignedInUser;
  let teammate: SignedInUser;
  let sequence = 0;

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    const seeder = new PrismaClient();
    await seeder.$connect();
    try {
      await seedLocalIdentities(seeder);
    } finally {
      await seeder.$disconnect();
    }
    app = await createApp();
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    prisma = app.get(PrismaService);
    owner = await signUpWithApiKey(baseUrl, {
      email: "projects-owner@example.com",
      password: "project-password-1",
      name: "Projects Owner",
      keyName: "projects-owner",
    });
    other = await signUpWithApiKey(baseUrl, {
      email: "projects-other@example.com",
      password: "project-password-1",
      name: "Other Owner",
      keyName: "projects-other",
    });
    teammate = await signUpInOrganization(baseUrl, prisma, {
      email: "projects-teammate@example.com",
      password: "project-password-1",
      name: "Teammate",
      keyName: "projects-teammate",
    }, owner.organizationId);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (isolated) {
      await dropIsolatedDatabase(isolated);
    }
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  beforeEach(async () => {
    store.objects.clear();
    await prisma.artifact.deleteMany();
    await prisma.project.deleteMany();
  });

  it("creates, lists, reads, updates, and deletes projects in the active organization", async () => {
    const created = await sendJson(owner, "POST", "/projects", {
      name: "  Launch plan  ",
      repositoryProviderDomain: " GitHub.COM ",
      repositoryId: " Acme/Acme-Backend ",
    });
    expect(created.response.status).toBe(201);
    const project = projectEnvelopeSchema.parse(created.body).project;
    expect(project.name).toBe("Launch plan");
    expect(project.repositoryProviderDomain).toBe("github.com");
    expect(project.repositoryId).toBe("acme/acme-backend");
    expect(project.organizationId).toBe(owner.organizationId);
    expect(project.createdByUserId).toBe(owner.userId);

    const listed = await sendJson(owner, "GET", "/projects");
    expect(listed.response.status).toBe(200);
    expect(projectListEnvelopeSchema.parse(listed.body).items.map((item) => item.id)).toEqual([project.id]);

    const read = await sendJson(owner, "GET", `/projects/${project.id}`);
    expect(read.response.status).toBe(200);
    expect(projectEnvelopeSchema.parse(read.body).project.id).toBe(project.id);

    const renamed = await sendJson(owner, "PATCH", `/projects/${project.id}`, { name: "  New launch plan " });
    expect(renamed.response.status).toBe(200);
    expect(projectEnvelopeSchema.parse(renamed.body).project.name).toBe("New launch plan");
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).repositoryId).toBe("acme/acme-backend");

    const teammateUpdate = await sendJson(teammate, "PATCH", `/projects/${project.id}`, { name: "Not mine" });
    expect(teammateUpdate.response.status).toBe(404);
    expect(errorCode(teammateUpdate)).toBe("PROJECT_NOT_FOUND");
    const teammateDelete = await sendJson(teammate, "DELETE", `/projects/${project.id}`);
    expect(teammateDelete.response.status).toBe(404);
    expect(errorCode(teammateDelete)).toBe("PROJECT_NOT_FOUND");

    const deleted = await sendJson(owner, "DELETE", `/projects/${project.id}`);
    expect(deleted.response.status).toBe(204);
    expect(await prisma.project.findUnique({ where: { id: project.id } })).toBeNull();
    const missing = await sendJson(owner, "GET", `/projects/${project.id}`);
    expect(missing.response.status).toBe(404);
    expect(await errorMessage(missing)).toEqual({
      code: "PROJECT_NOT_FOUND",
      message: PROJECT_NOT_FOUND_MESSAGE,
    });
  });

  it("normalizes git fields and rejects invalid names and pairings", async () => {
    const nonGit = await sendJson(owner, "POST", "/projects", {
      name: "Notes",
      repositoryProviderDomain: "   ",
      repositoryId: "",
    });
    expect(nonGit.response.status).toBe(201);
    const nonGitProject = projectEnvelopeSchema.parse(nonGit.body).project;
    expect(nonGitProject.repositoryProviderDomain).toBeNull();
    expect(nonGitProject.repositoryId).toBeNull();

    const invalidCreate = await sendJson(owner, "POST", "/projects", {
      name: "Broken",
      repositoryProviderDomain: "github.com",
      repositoryId: null,
    });
    expect(invalidCreate.response.status).toBe(400);
    expect(await errorMessage(invalidCreate)).toEqual({
      code: "INVALID_REQUEST",
      message: PROJECT_REPOSITORY_PAIR_MESSAGE,
    });

    const onlyRepository = await sendJson(owner, "POST", "/projects", {
      name: "Broken",
      repositoryProviderDomain: "",
      repositoryId: "acme/backend",
    });
    expect(onlyRepository.response.status).toBe(400);
    expect((await errorMessage(onlyRepository)).message).toBe(PROJECT_REPOSITORY_PAIR_MESSAGE);

    const blankName = await sendJson(owner, "POST", "/projects", { name: "   " });
    expect(blankName.response.status).toBe(400);
    expect((await errorMessage(blankName)).message).toBe(PROJECT_NAME_MESSAGE);
    const longName = await sendJson(owner, "POST", "/projects", { name: "a".repeat(121) });
    expect(longName.response.status).toBe(400);
    expect((await errorMessage(longName)).message).toBe(PROJECT_NAME_MESSAGE);

    const selfHosted = await sendJson(owner, "POST", "/projects", {
      name: "Self-hosted nested repository",
      repositoryProviderDomain: "  Git.Example.COM  ",
      repositoryId: "  Team/Sub-Team/Nested.Repo  ",
    });
    expect(selfHosted.response.status).toBe(201);
    const nestedProject = projectEnvelopeSchema.parse(selfHosted.body).project;
    expect(nestedProject.repositoryProviderDomain).toBe("git.example.com");
    expect(nestedProject.repositoryId).toBe("team/sub-team/nested.repo");

    for (const repositoryProviderDomain of [
      "https://example.com/path",
      "git.example.com/team",
      "git.example.com:8443",
      "example com",
      "-git.example.com",
      "git..example.com",
    ]) {
      const invalidHost = await sendJson(owner, "POST", "/projects", {
        name: "Bad host",
        repositoryProviderDomain,
        repositoryId: "acme/backend",
      });
      expect(invalidHost.response.status, repositoryProviderDomain).toBe(400);
      expect((await errorMessage(invalidHost)).message).toBe(PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE);
    }

    for (const repositoryId of [
      "single word",
      "backend",
      "/acme/backend",
      "acme/backend/",
      "acme//backend",
      "acme/../backend",
      "acme/back end",
    ]) {
      const invalidRepository = await sendJson(owner, "POST", "/projects", {
        name: "Bad repository",
        repositoryProviderDomain: "git.example.com",
        repositoryId,
      });
      expect(invalidRepository.response.status, repositoryId).toBe(400);
      expect((await errorMessage(invalidRepository)).message).toBe(PROJECT_REPOSITORY_ID_MESSAGE);
    }

    const invalidHostUpdate = await sendJson(owner, "PATCH", `/projects/${nestedProject.id}`, {
      repositoryProviderDomain: "https://example.com/path",
      repositoryId: "team/sub-group/backend",
    });
    expect(invalidHostUpdate.response.status).toBe(400);
    expect((await errorMessage(invalidHostUpdate)).message).toBe(PROJECT_REPOSITORY_PROVIDER_DOMAIN_MESSAGE);
    const invalidRepositoryUpdate = await sendJson(owner, "PATCH", `/projects/${nestedProject.id}`, {
      repositoryProviderDomain: "git.example.com",
      repositoryId: "single word",
    });
    expect(invalidRepositoryUpdate.response.status).toBe(400);
    expect((await errorMessage(invalidRepositoryUpdate)).message).toBe(PROJECT_REPOSITORY_ID_MESSAGE);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: nestedProject.id } })).repositoryId)
      .toBe("team/sub-team/nested.repo");

    const linked = await sendJson(owner, "POST", "/projects", {
      name: "Backend",
      repositoryProviderDomain: "GitHub.com",
      repositoryId: "Acme/Backend",
    });
    expect(linked.response.status).toBe(201);
    const linkedProject = projectEnvelopeSchema.parse(linked.body).project;

    const partialUpdate = await sendJson(owner, "PATCH", `/projects/${linkedProject.id}`, {
      repositoryProviderDomain: "gitlab.com",
    });
    expect(partialUpdate.response.status).toBe(200);
    const partialUpdateProject = projectEnvelopeSchema.parse(partialUpdate.body).project;
    expect(partialUpdateProject.repositoryProviderDomain).toBe("gitlab.com");
    expect(partialUpdateProject.repositoryId).toBe("acme/backend");

    const brokenUpdate = await sendJson(owner, "PATCH", `/projects/${partialUpdateProject.id}`, {
      repositoryId: null,
    });
    expect(brokenUpdate.response.status).toBe(400);
    expect((await errorMessage(brokenUpdate)).message).toBe(PROJECT_REPOSITORY_PAIR_MESSAGE);

    const unlinked = await sendJson(owner, "PATCH", `/projects/${linkedProject.id}`, {
      repositoryProviderDomain: null,
      repositoryId: null,
    });
    expect(unlinked.response.status).toBe(200);
    const unlinkedProject = projectEnvelopeSchema.parse(unlinked.body).project;
    expect(unlinkedProject.repositoryProviderDomain).toBeNull();
    expect(unlinkedProject.repositoryId).toBeNull();

    const emptyUpdate = await sendJson(owner, "PATCH", `/projects/${linkedProject.id}`, {});
    expect(emptyUpdate.response.status).toBe(400);
    expect((await errorMessage(emptyUpdate)).message).toBe(UPDATE_PROJECT_REQUEST_MESSAGE);
  });

  it("enforces paired CHECK, partial unique linked repository, empty name CHECK, and max length", async () => {
    const pairId = randomUUID();
    await expect(prisma.$executeRaw`
      INSERT INTO project (
        id, organization_id, created_by_user_id, name,
        repository_provider_domain, repository_id, created_at, updated_at
      ) VALUES (
        ${pairId}::uuid, ${owner.organizationId}, ${owner.userId}, 'Broken',
        'github.com', NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
    `).rejects.toThrow(/project_repository_pair_check/);

    const whitespaceNameId = randomUUID();
    await expect(prisma.$executeRaw`
      INSERT INTO project (
        id, organization_id, created_by_user_id, name,
        repository_provider_domain, repository_id, created_at, updated_at
      ) VALUES (
        ${whitespaceNameId}::uuid, ${owner.organizationId}, ${owner.userId}, ${" \t\n\r "},
        NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
    `).rejects.toThrow(/project_name_check/);

    const firstNonGit = await sendJson(owner, "POST", "/projects", { name: "First notes" });
    const secondNonGit = await sendJson(owner, "POST", "/projects", { name: "Second notes" });
    expect(firstNonGit.response.status).toBe(201);
    expect(secondNonGit.response.status).toBe(201);

    const firstLinked = await sendJson(owner, "POST", "/projects", {
      name: "Backend",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/backend",
    });
    expect(firstLinked.response.status).toBe(201);
    const duplicate = await sendJson(owner, "POST", "/projects", {
      name: "Another backend",
      repositoryProviderDomain: "GitHub.com",
      repositoryId: "Acme/Backend",
    });
    expect(duplicate.response.status).toBe(409);
    expect(await errorMessage(duplicate)).toEqual({
      code: "PROJECT_CONFLICT",
      message: PROJECT_CONFLICT_MESSAGE,
    });

    const duplicateRawId = randomUUID();
    await expect(prisma.$executeRaw`
      INSERT INTO project (
        id, organization_id, created_by_user_id, name,
        repository_provider_domain, repository_id, created_at, updated_at
      ) VALUES (
        ${duplicateRawId}::uuid, ${owner.organizationId}, ${owner.userId}, 'Raw duplicate',
        'github.com', 'acme/backend', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
    `).rejects.toThrow(/23505/);

    const otherOrgLinked = await sendJson(other, "POST", "/projects", {
      name: "Backend elsewhere",
      repositoryProviderDomain: "github.com",
      repositoryId: "acme/backend",
    });
    expect(otherOrgLinked.response.status).toBe(201);

    const longRawId = randomUUID();
    await expect(prisma.$executeRaw`
      INSERT INTO project (
        id, organization_id, created_by_user_id, name,
        repository_provider_domain, repository_id, created_at, updated_at
      ) VALUES (
        ${longRawId}::uuid, ${owner.organizationId}, ${owner.userId}, ${"a".repeat(121)},
        NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
    `).rejects.toThrow(/too long/);
  });

  it("scopes project reads and writes to the caller's active organization", async () => {
    const ownerProject = await createProject(owner, { name: "Owner project" });
    const otherProject = await createProject(other, { name: "Other project" });

    const ownerList = await sendJson(owner, "GET", "/projects");
    expect(projectListEnvelopeSchema.parse(ownerList.body).items.map((item) => item.id)).toEqual([ownerProject.id]);
    const otherList = await sendJson(other, "GET", "/projects");
    expect(projectListEnvelopeSchema.parse(otherList.body).items.map((item) => item.id)).toEqual([otherProject.id]);

    for (const method of ["GET", "PATCH", "DELETE"] as const) {
      const response = await sendJson(owner, method, `/projects/${otherProject.id}`, method === "PATCH" ? { name: "Nope" } : undefined);
      expect(response.response.status).toBe(404);
      expect(await errorMessage(response)).toEqual({
        code: "PROJECT_NOT_FOUND",
        message: PROJECT_NOT_FOUND_MESSAGE,
      });
    }

    const invalidId = await sendJson(owner, "GET", "/projects/not-a-uuid");
    expect(invalidId.response.status).toBe(400);
    expect(errorCode(invalidId)).toBe("INVALID_REQUEST");
  });

  it("links, changes, clears, and filters artifact project ids within the active organization", async () => {
    const project = await createProject(owner, { name: "Linked work" });
    const secondProject = await createProject(owner, { name: "Second work" });
    const otherProject = await createProject(other, { name: "Other work" });

    const upload = await uploadArtifact(owner, "linked.html", "<p>linked</p>", project.id);
    expect(upload.response.status).toBe(201);
    const uploaded = artifactEnvelopeSchema.parse(upload.body).artifact;
    expect(uploaded.projectId).toBe(project.id);

    const unlinkedUpload = await uploadArtifact(owner, "plain.html", "<p>plain</p>");
    expect(unlinkedUpload.response.status).toBe(201);
    expect(artifactEnvelopeSchema.parse(unlinkedUpload.body).artifact.projectId).toBeNull();

    const changed = await sendJson(owner, "PATCH", `/artifacts/${uploaded.id}/project`, { projectId: secondProject.id });
    expect(changed.response.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(changed.body).artifact.projectId).toBe(secondProject.id);

    const filtered = await sendJson(owner, "GET", `/artifacts?view=mine&projectId=${secondProject.id}`);
    expect(filtered.response.status).toBe(200);
    const filteredItems = artifactListEnvelopeSchema.parse(filtered.body).items;
    expect(filteredItems.map((item) => item.id)).toEqual([uploaded.id]);
    expect(filteredItems[0]?.projectId).toBe(secondProject.id);

    const emptyFilter = await sendJson(owner, "GET", `/artifacts?view=mine&projectId=${project.id}`);
    expect(emptyFilter.response.status).toBe(200);
    expect(artifactListEnvelopeSchema.parse(emptyFilter.body).items).toEqual([]);

    const cleared = await sendJson(owner, "PATCH", `/artifacts/${uploaded.id}/project`, { projectId: null });
    expect(cleared.response.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(cleared.body).artifact.projectId).toBeNull();

    const all = await sendJson(owner, "GET", "/artifacts?view=mine");
    expect(artifactListEnvelopeSchema.parse(all.body).items.map((item) => item.id).sort()).toEqual([uploaded.id, artifactEnvelopeSchema.parse(unlinkedUpload.body).artifact.id].sort());

    const invalidBody = await sendJson(owner, "PATCH", `/artifacts/${uploaded.id}/project`, { projectId: "nope" });
    expect(invalidBody.response.status).toBe(400);
    expect(errorCode(invalidBody)).toBe("INVALID_REQUEST");

    const crossUploadBefore = await prisma.artifact.count({ where: { organizationId: owner.organizationId } });
    const crossUpload = await uploadArtifact(owner, "cross.html", "<p>cross</p>", otherProject.id);
    expect(crossUpload.response.status).toBe(404);
    expect(await errorMessage(crossUpload)).toEqual({
      code: "PROJECT_NOT_FOUND",
      message: PROJECT_NOT_FOUND_MESSAGE,
    });
    expect(await prisma.artifact.count({ where: { organizationId: owner.organizationId } })).toBe(crossUploadBefore);
    expect(store.objects.size).toBe(2);

    const crossChange = await sendJson(owner, "PATCH", `/artifacts/${uploaded.id}/project`, { projectId: otherProject.id });
    expect(crossChange.response.status).toBe(404);
    expect(errorCode(crossChange)).toBe("PROJECT_NOT_FOUND");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: uploaded.id } })).projectId).toBeNull();

    const crossFilter = await sendJson(owner, "GET", `/artifacts?view=mine&projectId=${otherProject.id}`);
    expect(crossFilter.response.status).toBe(404);
    expect(errorCode(crossFilter)).toBe("PROJECT_NOT_FOUND");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: uploaded.id } })).projectId).toBeNull();
  });

  it("deletes a project while keeping its artifacts and clearing their project id", async () => {
    const project = await createProject(owner, { name: "Disposable project" });
    const uploaded = await uploadArtifact(owner, "kept.html", "<p>kept</p>", project.id);
    const artifact = artifactEnvelopeSchema.parse(uploaded.body).artifact;

    const deleted = await sendJson(owner, "DELETE", `/projects/${project.id}`);
    expect(deleted.response.status).toBe(204);
    expect(await prisma.project.findUnique({ where: { id: project.id } })).toBeNull();
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.projectId).toBeNull();
    const read = await sendJson(owner, "GET", `/artifacts/${artifact.id}`);
    expect(read.response.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(read.body).artifact.projectId).toBeNull();
  });

  it("reassigns a removed member's projects and keeps user deletion unblocked", async () => {
    const member = await addMember(owner, "Leaving Member");
    const ownerMember = await prisma.member.findFirstOrThrow({
      where: { userId: owner.userId, organizationId: owner.organizationId },
    });
    const project = await createProject(member, { name: "Member project" });
    const uploaded = await uploadArtifact(member, "member.html", "<p>member</p>", project.id);
    const artifact = artifactEnvelopeSchema.parse(uploaded.body).artifact;
    const preview = await sendJson(owner, "GET", `/organization/members/${member.memberId}/removal-preview`, undefined, owner.cookie);
    expect(preview.response.status).toBe(200);
    const version = (preview.body as { version: string }).version;

    const transfer = await removeMember(owner, member.memberId, {
      artifacts: "transfer",
      recipientMemberId: ownerMember.id,
      privateArtifacts: "keep_private",
      version,
    });
    expect(transfer.response.status).toBe(200);

    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).createdByUserId).toBe(owner.userId);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).creatorUserId).toBe(owner.userId);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).projectId).toBe(project.id);
    await expect(prisma.user.delete({ where: { id: member.userId } })).resolves.toBeTruthy();
  });

  it("preserves a removed member's projects when their artifacts are deleted and lets the owner manage them", async () => {
    const member = await addMember(owner, "Deleted Member");
    const project = await createProject(member, { name: "Kept member project" });
    const uploaded = await uploadArtifact(member, "gone.html", "<p>gone</p>", project.id);
    const artifact = artifactEnvelopeSchema.parse(uploaded.body).artifact;
    const preview = await sendJson(owner, "GET", `/organization/members/${member.memberId}/removal-preview`, undefined, owner.cookie);
    expect(preview.response.status).toBe(200);
    const version = (preview.body as { version: string }).version;

    const removal = await removeMember(owner, member.memberId, { artifacts: "delete", version });
    expect(removal.response.status).toBe(200);
    const body = removal.body as { artifacts: { count: number; failedToDelete: number } };
    expect(body.artifacts.count).toBe(1);
    expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).createdByUserId).toBe(owner.userId);
    const managed = await sendJson(owner, "PATCH", `/projects/${project.id}`, { name: "Owner-managed project" });
    expect(managed.response.status).toBe(200);
    expect(projectEnvelopeSchema.parse(managed.body).project.name).toBe("Owner-managed project");
    const deleted = await sendJson(owner, "DELETE", `/projects/${project.id}`);
    expect(deleted.response.status).toBe(204);
    await expect(prisma.user.delete({ where: { id: member.userId } })).resolves.toBeTruthy();
  });

  it("keeps projects for a removed member who has no artifacts", async () => {
    const member = await addMember(owner, "Project-only Member");
    const project = await createProject(member, { name: "Project-only project" });
    const preview = await sendJson(owner, "GET", `/organization/members/${member.memberId}/removal-preview`, undefined, owner.cookie);
    expect(preview.response.status).toBe(200);
    expect((preview.body as { artifacts: { total: number } }).artifacts.total).toBe(0);
    const version = (preview.body as { version: string }).version;

    const removal = await removeMember(owner, member.memberId, { artifacts: "delete", version });
    expect(removal.response.status).toBe(200);
    expect((await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).createdByUserId).toBe(owner.userId);
    await expect(prisma.user.delete({ where: { id: member.userId } })).resolves.toBeTruthy();
  });

  it("purges artifacts and projects so the organization foreign key can be deleted", async () => {
    const purgeOrgId = `purge-${randomUUID()}`;
    const purgeUserEmail = `purge-${randomUUID()}@example.com`;
    await prisma.organization.create({
      data: { id: purgeOrgId, name: "Purge Org", slug: purgeOrgId, createdAt: new Date() },
    });
    const purgeUser = await createUserWithApiKey(prisma, {
      email: purgeUserEmail,
      name: "Purge Owner",
      keyName: "purge-key",
      organizationId: purgeOrgId,
      role: "owner",
    });
    const project = await createProject(purgeUser, { name: "Purge project" });
    const uploaded = await uploadArtifact(purgeUser, "purge.html", "<p>purge</p>", project.id);
    const artifact = artifactEnvelopeSchema.parse(uploaded.body).artifact;

    const artifactsRepository = app.get(ArtifactsRepository);
    const projectsRepository = app.get(ProjectsRepository);
    const purged = await purgeOrganizationContent({
      claimOrganizationArtifacts: (organizationId) =>
        artifactsRepository.claimOrganizationForPurge(organizationId, randomUUID()),
      completeDeletion: async (id) => {
        const claim = await artifactsRepository.readDeletionClaim(id);
        if (!claim) {
          return "missing";
        }
        return await artifactsRepository.finishDeletion({
          id,
          token: claim.token,
          contentRevision: claim.contentRevision,
          objectKey: claim.objectKey,
          caller: null,
        }) ? "deleted" : "conflict";
      },
      deleteOrganizationProjects: (organizationId) => projectsRepository.deleteByOrganization(organizationId),
    }, purgeOrgId);

    expect(purged.deletedArtifactIds).toEqual([artifact.id]);
    expect(purged.keptArtifactIds).toEqual([]);
    expect(await prisma.project.count({ where: { organizationId: purgeOrgId } })).toBe(0);
    await prisma.apikey.deleteMany({ where: { referenceId: purgeOrgId } });
    await expect(prisma.organization.delete({ where: { id: purgeOrgId } })).resolves.toBeTruthy();
    await prisma.user.delete({ where: { id: purgeUser.userId } });
  });

  it("supports MCP upload and list project filtering, including cross-organization rejection", async () => {
    const project = await createProject(owner, { name: "MCP project" });
    const otherProject = await createProject(other, { name: "Other MCP project" });

    const linked = await callTool(owner.apiKey, "factrove_upload", {
      content: "<p>mcp linked</p>",
      format: "html",
      project: project.id,
    });
    expect(linked.isError).toBe(false);
    expect((linked.structured as { project_id: string }).project_id).toBe(project.id);

    const unlinked = await callTool(owner.apiKey, "factrove_upload", {
      content: "<p>mcp unlinked</p>",
      format: "html",
    });
    expect(unlinked.isError).toBe(false);
    expect((unlinked.structured as { project_id: string | null }).project_id).toBeNull();

    const filtered = await callTool(owner.apiKey, "factrove_list", {
      view: "mine",
      project: project.id,
    });
    expect(filtered.isError).toBe(false);
    const filteredItems = (filtered.structured as { items: Array<{ project_id: string | null }> }).items;
    expect(filteredItems.map((item) => item.project_id)).toEqual([project.id]);

    const all = await callTool(owner.apiKey, "factrove_list", { view: "mine" });
    expect(all.isError).toBe(false);
    const allItems = (all.structured as { items: Array<{ project_id: string | null }> }).items;
    expect(allItems.map((item) => item.project_id).sort()).toEqual([project.id, null].sort());

    const crossUpload = await callTool(owner.apiKey, "factrove_upload", {
      content: "<p>cross</p>",
      format: "html",
      project: otherProject.id,
    });
    expect(crossUpload.isError).toBe(true);
    expect(crossUpload.structured).toEqual({
      code: "PROJECT_NOT_FOUND",
      message: PROJECT_NOT_FOUND_MESSAGE,
    });

    const crossList = await callTool(owner.apiKey, "factrove_list", {
      view: "mine",
      project: otherProject.id,
    });
    expect(crossList.isError).toBe(true);
    expect(crossList.structured).toEqual({
      code: "PROJECT_NOT_FOUND",
      message: PROJECT_NOT_FOUND_MESSAGE,
    });
  });

  it("clears a project link atomically when an artifact moves organizations and never exposes it to the destination", async () => {
    const sourceOrgId = `source-${randomUUID()}`;
    await prisma.organization.create({
      data: { id: sourceOrgId, name: "Source Org", slug: sourceOrgId, createdAt: new Date() },
    });
    const projectId = randomUUID();
    await prisma.project.create({
      data: {
        id: projectId,
        organizationId: sourceOrgId,
        createdByUserId: owner.userId,
        name: "Source project",
      },
    });
    const otherProject = await createProject(owner, { name: "Destination project" });
    const artifactId = randomUUID();
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: sourceOrgId,
        projectId,
        accessType: "private",
        type: "general",
        name: "Moving artifact",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${artifactId}/${randomUUID()}.html`,
        uploadedAt: new Date(),
      },
    });

    await expect(prisma.artifact.update({
      where: { id: artifactId },
      data: { projectId: otherProject.id },
    })).rejects.toThrow();
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBe(projectId);
    await expect(prisma.artifact.create({
      data: {
        id: randomUUID(),
        creatorUserId: owner.userId,
        organizationId: sourceOrgId,
        projectId: otherProject.id,
        accessType: "private",
        type: "general",
        name: "Cross-organization insert",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${randomUUID()}.html`,
        uploadedAt: new Date(),
      },
    })).rejects.toThrow(/cannot link project/);
    await expect(prisma.project.update({
      where: { id: projectId },
      data: { organizationId: owner.organizationId },
    })).rejects.toThrow(/cannot move to another organization/);

    const movedArtifactId = randomUUID();
    await prisma.artifact.create({
      data: {
        id: movedArtifactId,
        creatorUserId: owner.userId,
        organizationId: sourceOrgId,
        projectId,
        accessType: "private",
        type: "general",
        name: "Raw organization move",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${movedArtifactId}/${randomUUID()}.html`,
        uploadedAt: new Date(),
      },
    });
    await prisma.artifact.update({
      where: { id: movedArtifactId },
      data: { organizationId: owner.organizationId },
    });
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: movedArtifactId } })).projectId).toBeNull();

    const shared = await sendJson(owner, "PATCH", `/artifacts/${artifactId}`, {
      accessType: "org_shared",
      organizationId: owner.organizationId,
    }, owner.cookie);
    expect(shared.response.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(shared.body).artifact.projectId).toBeNull();
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBeNull();

    const listed = await sendJson(owner, "GET", "/artifacts?view=org", undefined, owner.cookie);
    expect(listed.response.status).toBe(200);
    const destinationItems = artifactListEnvelopeSchema.parse(listed.body).items;
    expect(destinationItems.find((item) => item.id === artifactId)?.projectId).toBeNull();

    const mcpList = await callTool(owner.apiKey, "factrove_list", { view: "org" });
    expect(mcpList.isError).toBe(false);
    const mcpItems = (mcpList.structured as { items: Array<{ id: string; project_id: string | null }> }).items;
    expect(mcpItems.find((item) => item.id === artifactId)?.project_id).toBeNull();

    await prisma.artifact.delete({ where: { id: artifactId } });
    await prisma.artifact.delete({ where: { id: movedArtifactId } });
    await prisma.project.delete({ where: { id: projectId } });
    await prisma.organization.delete({ where: { id: sourceOrgId } });
  });

  async function createApp(): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
      .overrideProvider(API_CONFIG)
      .useValue(config)
      .overrideProvider(BLOB_STORE)
      .useValue(store)
      .compile();
    const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
    configureHttpApp(application);
    await application.init();
    return application;
  }

  async function sendJson(
    user: SignedInUser,
    method: string,
    path: string,
    body?: unknown,
    cookie?: string,
  ): Promise<JsonResponse> {
    const headers: Record<string, string> = cookie
      ? { cookie, origin: "http://localhost:3000" }
      : { authorization: `Bearer ${user.apiKey}` };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { response, body: text.length === 0 ? undefined : JSON.parse(text) };
  }

  async function uploadArtifact(
    user: SignedInUser,
    filename: string,
    content: string,
    projectId?: string,
  ): Promise<JsonResponse> {
    const form = new FormData();
    form.append("file", new Blob([content], { type: "text/html" }), filename);
    if (projectId !== undefined) {
      form.append("projectId", projectId);
    }
    const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${user.apiKey}` },
      body: form,
    });
    const text = await response.text();
    return { response, body: text.length === 0 ? undefined : JSON.parse(text) };
  }

  async function createProject(user: SignedInUser, body: Record<string, unknown>): Promise<{ id: string; name: string }> {
    const created = await sendJson(user, "POST", "/projects", body);
    expect(created.response.status).toBe(201);
    return projectEnvelopeSchema.parse(created.body).project;
  }

  async function addMember(org: SignedInUser, name: string): Promise<SignedInUser & { memberId: string }> {
    sequence += 1;
    const user = await signUpInOrganization(baseUrl, prisma, {
      email: `projects-member-${sequence}@example.com`,
      password: "project-password-1",
      name,
      keyName: `projects-member-${sequence}`,
    }, org.organizationId);
    const row = await prisma.member.findFirstOrThrow({
      where: { userId: user.userId, organizationId: org.organizationId },
    });
    return { ...user, memberId: row.id };
  }

  async function removeMember(
    ownerUser: SignedInUser,
    memberId: string,
    body: Record<string, unknown>,
  ): Promise<JsonResponse> {
    const response = await fetch(`${baseUrl}/api/v1/organization/members/${memberId}`, {
      method: "DELETE",
      headers: {
        cookie: ownerUser.cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { response, body: text.length === 0 ? undefined : JSON.parse(text) };
  }

  async function callTool(apiKey: string, name: string, args: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      result?: { isError?: boolean; structuredContent?: unknown };
      error?: unknown;
    };
    const result = body.result ?? {};
    return {
      isError: result.isError ?? false,
      structured: result.structuredContent,
      rpcError: body.error,
    };
  }

  async function errorMessage(result: JsonResponse) {
    return apiErrorSchema.parse(result.body).error;
  }

  function errorCode(result: JsonResponse): string | undefined {
    return (result.body as { error?: { code?: string } } | undefined)?.error?.code;
  }
});
