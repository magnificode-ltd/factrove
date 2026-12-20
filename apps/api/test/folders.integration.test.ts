import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  MAX_FOLDERS_PER_ORGANIZATION,
  apiErrorSchema,
  artifactEnvelopeSchema,
  folderEnvelopeSchema,
  type FolderDto,
} from "@factrove/contracts";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { localOrganizationFixture, seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, type BlobStore } from "../src/storage/blob-store.js";
import { addOwnedOrganization, signUpInOrganization, TEST_AUTH_SECRET, type SignedInUser } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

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
    const body = stored;
    return {
      body: (async function* storedBody() {
        yield body;
      })(),
    };
  }

  async delete(objectKey: string): Promise<void> {
    this.objects.delete(objectKey);
  }
}

describe("artifact folders", () => {
  const store = new MemoryBlobStore();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let prisma: PrismaService;
  let owner: SignedInUser;
  let member: SignedInUser;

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
    app = await createApp(config, store);
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    activeBaseUrl = baseUrl;
    prisma = app.get(PrismaService);
    owner = await signUpInOrganization(baseUrl, prisma, {
      email: "folder-owner@example.invalid",
      password: "owner-password-1",
      name: "Folder Owner",
      keyName: "folder-owner",
    }, localOrganizationFixture.id);
    member = await signUpInOrganization(baseUrl, prisma, {
      email: "folder-member@example.invalid",
      password: "member-password-1",
      name: "Folder Member",
      keyName: "folder-member",
    }, localOrganizationFixture.id);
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
    await prisma.folder.deleteMany();
  });

  it("requires a session or API key", async () => {
    const response = await fetch(`${baseUrl}/api/v1/folders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Plans" }),
    });
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("keeps sibling names unique per access scope, ignoring case", async () => {
    const plans = await createdFolder(owner, { name: "Plans" });
    const again = await createFolder(owner, { name: "plans" });
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toEqual({
      code: "FOLDER_NAME_TAKEN",
      message: "A folder with that name already exists here.",
    });

    const org = await createdFolder(owner, { name: "Plans", accessType: "org_shared" });
    const memberPrivate = await createdFolder(member, { name: "Plans" });
    const nested = await createdFolder(owner, { name: "Plans", parentId: plans.id });
    const draft = await createdFolder(owner, { name: "Draft" });
    expect(memberPrivate.accessType).toBe("private");
    expect(nested.parentId).toBe(plans.id);

    const rootTaken = await renameFolder(owner, draft.id, "plans");
    expect(rootTaken.status).toBe(409);
    expect((await errorOf(rootTaken)).code).toBe("FOLDER_NAME_TAKEN");
    const moved = await moveFolder(owner, draft.id, plans.id);
    expect(moved.status).toBe(200);
    const childTaken = await renameFolder(owner, draft.id, "Plans");
    expect(childTaken.status).toBe(409);
    expect((await errorOf(childTaken)).code).toBe("FOLDER_NAME_TAKEN");

    const mine = await listFolders(owner, "mine");
    const orgList = await listFolders(member, "org");
    expect(mine.items.map((item) => item.name).sort()).toEqual(["Draft", "Plans", "Plans", "Plans"]);
    expect(orgList.items.map((item) => item.id)).toEqual([org.id]);
    expect(orgList.items.some((item) => item.accessType === "private")).toBe(false);
  });

  it("rejects a parent with different access, a cycle, and depth greater than 5", async () => {
    const orgRoot = await createdFolder(owner, { name: "Shared", accessType: "org_shared" });
    const privateRoot = await createdFolder(owner, { name: "Private" });
    const crossed = await createFolder(owner, { name: "Nope", parentId: orgRoot.id, accessType: "private" });
    expect(crossed.status).toBe(400);
    expect((await errorOf(crossed)).code).toBe("INVALID_REQUEST");

    const ids = [privateRoot.id];
    for (let level = 2; level <= 5; level += 1) {
      const created = await createdFolder(owner, { name: `Level ${level}`, parentId: ids[ids.length - 1] });
      ids.push(created.id);
    }
    const tooDeep = await createFolder(owner, { name: "Level 6", parentId: ids[4] });
    expect(tooDeep.status).toBe(400);
    expect(await errorOf(tooDeep)).toEqual({
      code: "INVALID_REQUEST",
      message: "A folder can be nested at most 5 levels deep.",
    });

    const intoSelf = await moveFolder(owner, ids[0], ids[4]);
    expect(intoSelf.status).toBe(400);
    expect(await errorOf(intoSelf)).toEqual({
      code: "INVALID_REQUEST",
      message: "A folder cannot be moved into itself.",
    });
    expect((await prisma.folder.findUniqueOrThrow({ where: { id: ids[0] } })).parentId).toBeNull();

    const otherRoot = await createdFolder(owner, { name: "Other" });
    const tooDeepMove = await moveFolder(owner, ids[0], otherRoot.id);
    expect(tooDeepMove.status).toBe(400);
    expect((await errorOf(tooDeepMove)).message).toBe("A folder can be nested at most 5 levels deep.");
    const leafMove = await moveFolder(owner, ids[4], otherRoot.id);
    expect(leafMove.status).toBe(200);
    expect(folderEnvelopeSchema.parse(await leafMove.json()).folder.parentId).toBe(otherRoot.id);
  });

  it("refuses to delete a folder that still holds a folder or an artifact", async () => {
    const parent = await createdFolder(owner, { name: "Parent" });
    const child = await createdFolder(owner, { name: "Child", parentId: parent.id });
    const blocked = await deleteFolder(owner, parent.id);
    expect(blocked.status).toBe(409);
    expect(await errorOf(blocked)).toEqual({
      code: "FOLDER_NOT_EMPTY",
      message: "This folder is not empty.",
    });
    expect(await prisma.folder.count({ where: { id: parent.id } })).toBe(1);

    const removedChild = await deleteFolder(owner, child.id);
    expect(removedChild.status).toBe(204);
    const artifact = await uploaded(owner, { folderId: parent.id });
    const blockedByArtifact = await deleteFolder(owner, parent.id);
    expect(blockedByArtifact.status).toBe(409);
    expect(await prisma.artifact.count({ where: { id: artifact.id } })).toBe(1);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).folderId).toBe(parent.id);

    const removedArtifact = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(removedArtifact.status).toBe(204);
    const removed = await deleteFolder(owner, parent.id);
    expect(removed.status).toBe(204);
    expect(await prisma.folder.count({ where: { id: parent.id } })).toBe(0);
  });

  it("stops at 200 folders in one organization", async () => {
    const now = new Date();
    await prisma.folder.createMany({
      data: Array.from({ length: MAX_FOLDERS_PER_ORGANIZATION }, (_, index) => ({
        id: randomUUID(),
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        accessType: "private" as const,
        name: `Cap ${index.toString().padStart(3, "0")}`,
        createdAt: now,
        updatedAt: now,
      })),
    });
    const overflow = await createFolder(owner, { name: "One more" });
    expect(overflow.status).toBe(400);
    expect(await errorOf(overflow)).toEqual({
      code: "FOLDER_LIMIT",
      message: "This organization already has 200 folders.",
    });
    expect(await prisma.folder.count({ where: { organizationId: localOrganizationFixture.id } })).toBe(200);
  });

  it("files artifacts by the placement rules and leaves object storage unchanged", async () => {
    const privateFolder = await createdFolder(owner, { name: "Private" });
    const orgFolder = await createdFolder(owner, { name: "Org", accessType: "org_shared" });
    const memberPrivate = await createdFolder(member, { name: "Member private" });

    const atRoot = await uploaded(owner, {});
    expect(atRoot.folderId).toBeNull();
    const filed = await uploaded(owner, { folderId: privateFolder.id });
    expect(filed.folderId).toBe(privateFolder.id);
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: filed.id } });
    const keysBefore = [...store.objects.keys()].sort();

    const privateInOrg = await uploadResponse(owner, { folderId: orgFolder.id });
    expect(privateInOrg.status).toBe(400);
    expect((await errorOf(privateInOrg)).message).toBe("That artifact cannot be placed in this folder.");
    expect([...store.objects.keys()].sort()).toEqual(keysBefore);

    const shared = await uploaded(owner, { accessType: "org_shared", folderId: orgFolder.id });
    expect(shared.folderId).toBe(orgFolder.id);
    const sharedKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: shared.id } })).objectKey;
    const keysAfterUpload = [...store.objects.keys()].sort();
    const intoOwnPrivate = await moveArtifact(owner, shared.id, privateFolder.id);
    expect(intoOwnPrivate.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await intoOwnPrivate.json()).artifact.folderId).toBe(privateFolder.id);

    const privateIntoOrg = await moveArtifact(owner, filed.id, orgFolder.id);
    expect(privateIntoOrg.status).toBe(400);
    expect((await errorOf(privateIntoOrg)).message).toBe("That artifact cannot be placed in this folder.");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: filed.id } })).folderId).toBe(privateFolder.id);

    const intoStranger = await moveArtifact(owner, shared.id, memberPrivate.id);
    expect(intoStranger.status).toBe(404);
    expect((await errorOf(intoStranger)).code).toBe("FOLDER_NOT_FOUND");
    const backToOrg = await moveArtifact(owner, shared.id, orgFolder.id);
    expect(backToOrg.status).toBe(200);
    const toRoot = await moveArtifact(owner, shared.id, null);
    expect(toRoot.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await toRoot.json()).artifact.folderId).toBeNull();

    const afterMove = await prisma.artifact.findUniqueOrThrow({ where: { id: filed.id } });
    const sharedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: shared.id } });
    expect(afterMove.objectKey).toBe(before.objectKey);
    expect(afterMove.contentRevision).toBe(before.contentRevision);
    expect(sharedRow.objectKey).toBe(sharedKey);
    expect([...store.objects.keys()].sort()).toEqual(keysAfterUpload);

    const flat = await listArtifacts(owner, "mine");
    expect(flat.items.map((item) => item.id).sort()).toEqual([atRoot.id, filed.id, shared.id].sort());
    const inFolder = await listArtifacts(owner, "mine", privateFolder.id);
    expect(inFolder.items.map((item) => item.id)).toEqual([filed.id]);
    const roots = await listArtifacts(owner, "mine", "root");
    expect(roots.items.map((item) => item.id).sort()).toEqual([atRoot.id, shared.id].sort());

    const replaced = await fetch(`${baseUrl}/api/v1/artifacts/${filed.id}/content`, {
      method: "PUT",
      headers: { authorization: `Bearer ${owner.apiKey}` },
      body: fileForm("next.html", { folderId: privateFolder.id }),
    });
    expect(replaced.status).toBe(400);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: filed.id } })).folderId).toBe(privateFolder.id);

    const renamed = await fetch(`${baseUrl}/api/v1/artifacts/${filed.id}/name`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Renamed" }),
    });
    expect(renamed.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await renamed.json()).artifact.folderId).toBe(privateFolder.id);

    const strangerRename = await renameFolder(member, orgFolder.id, "Taken");
    expect(strangerRename.status).toBe(404);
    expect((await errorOf(strangerRename)).code).toBe("FOLDER_NOT_FOUND");
  });

  it("keeps an org-shared artifact in a private folder and hides that folder from other members", async () => {
    const folder = await createdFolder(owner, { name: "Owner only" });
    const artifact = await uploaded(owner, { folderId: folder.id });
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });

    const shared = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ accessType: "org_shared", organizationId: owner.organizationId }),
    });
    expect(shared.status).toBe(200);
    const ownerBody = artifactEnvelopeSchema.parse(await shared.json());
    expect(ownerBody.artifact.accessType).toBe("org_shared");
    expect(ownerBody.artifact.folderId).toBe(folder.id);
    const afterShare = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(afterShare.folderId).toBe(folder.id);
    expect(afterShare.objectKey).toBe(stored.objectKey);
    expect(store.objects.has(stored.objectKey)).toBe(true);

    const memberDetail = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    expect(memberDetail.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await memberDetail.json()).artifact.folderId).toBeNull();

    const memberRoot = await listArtifacts(member, "org", "root");
    expect(memberRoot.items.map((item) => item.id)).toEqual([artifact.id]);
    expect(memberRoot.items[0]?.folderId).toBeNull();
    const ownerRoot = await listArtifacts(owner, "org", "root");
    expect(ownerRoot.items.map((item) => item.id)).toEqual([]);
    const ownerFolder = await listArtifacts(owner, "org", folder.id);
    expect(ownerFolder.items.map((item) => item.id)).toEqual([artifact.id]);
    const hidden = await listArtifactsResponse(member, "org", folder.id);
    expect(hidden.status).toBe(404);
    expect((await errorOf(hidden)).code).toBe("FOLDER_NOT_FOUND");

    const link = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(link.status).toBe(200);
    const shareUrl = new URL((await link.json() as { share: { shareUrl: string } }).share.shareUrl);
    const token = shareUrl.pathname.split("/").filter(Boolean).at(-1);
    const published = await fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`);
    expect(published.status).toBe(200);
    const publicBody = await published.json() as { artifact: Record<string, unknown> };
    expect(publicBody.artifact.folderId).toBeUndefined();
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).folderId).toBe(folder.id);
  });

  it("clears a folder when a session share moves the artifact to another organization", async () => {
    const orgB = "org-folder-share-b";
    const folder = await createdFolder(owner, { name: "Leaving" });
    const artifact = await uploaded(owner, { folderId: folder.id });
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    await addOwnedOrganization(prisma, owner.userId, orgB);
    await prisma.session.updateMany({
      where: { userId: owner.userId },
      data: { activeOrganizationId: orgB },
    });
    try {
      const shared = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
        method: "PATCH",
        headers: {
          cookie: owner.cookie,
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessType: "org_shared", organizationId: orgB }),
      });
      expect(shared.status).toBe(200);
      const body = artifactEnvelopeSchema.parse(await shared.json());
      expect(body.artifact.organizationId).toBe(orgB);
      expect(body.artifact.accessType).toBe("org_shared");
      expect(body.artifact.folderId).toBeNull();
      const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(after.folderId).toBeNull();
      expect(after.objectKey).toBe(stored.objectKey);
      expect(store.objects.has(stored.objectKey)).toBe(true);

      const unfile = await moveArtifact(owner, artifact.id, null);
      expect(unfile.status).toBe(404);
      const removed = await deleteFolder(owner, folder.id);
      expect(removed.status).toBe(204);
      expect(await prisma.folder.count({ where: { id: folder.id } })).toBe(0);
    } finally {
      await prisma.session.updateMany({
        where: { userId: owner.userId },
        data: { activeOrganizationId: null },
      });
      await prisma.artifact.deleteMany({ where: { organizationId: orgB } });
      await prisma.member.deleteMany({ where: { organizationId: orgB } });
      await prisma.organization.deleteMany({ where: { id: orgB } });
    }
  });

  it("lists a folder when the folder query uses a different UUID letter case", async () => {
    const folder = await createdFolder(owner, { name: "Case" });
    const artifact = await uploaded(owner, { folderId: folder.id });
    const listed = await listArtifacts(owner, "mine", folder.id.toUpperCase());
    expect(listed.items.map((item) => item.id)).toEqual([artifact.id]);
    expect(listed.items[0]?.folderId).toBe(folder.id);
  });
});

async function createApp(appConfig: ApiConfig, store: BlobStore): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
    .overrideProvider(API_CONFIG)
    .useValue(appConfig)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  return application;
}

function authHeaders(user: SignedInUser, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${user.apiKey}`,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

function createFolder(user: SignedInUser, body: { name: string; accessType?: "private" | "org_shared"; parentId?: string }): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/folders`, {
    method: "POST",
    headers: authHeaders(user, true),
    body: JSON.stringify(body),
  });
}

async function createdFolder(
  user: SignedInUser,
  body: { name: string; accessType?: "private" | "org_shared"; parentId?: string },
): Promise<FolderDto> {
  const response = await createFolder(user, body);
  if (response.status !== 201) {
    throw new Error(`expected 201, got ${response.status}: ${await response.text()}`);
  }
  return folderEnvelopeSchema.parse(await response.json()).folder;
}

function renameFolder(user: SignedInUser, id: string, name: string): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/folders/${id}/name`, {
    method: "PATCH",
    headers: authHeaders(user, true),
    body: JSON.stringify({ name }),
  });
}

function moveFolder(user: SignedInUser, id: string, parentId: string | null): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/folders/${id}/parent`, {
    method: "PATCH",
    headers: authHeaders(user, true),
    body: JSON.stringify({ parentId }),
  });
}

function deleteFolder(user: SignedInUser, id: string): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/folders/${id}`, {
    method: "DELETE",
    headers: authHeaders(user),
  });
}

async function listFolders(user: SignedInUser, view: "mine" | "org"): Promise<{ items: Array<{ id: string; name: string; accessType: string }> }> {
  const response = await fetch(`${baseUrlOf()}/api/v1/folders?view=${view}`, { headers: authHeaders(user) });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ items: Array<{ id: string; name: string; accessType: string }> }>;
}

function fileForm(filename: string, fields: Record<string, string>): FormData {
  const form = new FormData();
  form.append("file", new Blob(["<p>folder</p>"]), filename);
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  return form;
}

function uploadResponse(user: SignedInUser, fields: Record<string, string>): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/artifacts`, {
    method: "POST",
    headers: authHeaders(user),
    body: fileForm("notes.html", fields),
  });
}

async function uploaded(user: SignedInUser, fields: Record<string, string>): Promise<{ id: string; folderId: string | null }> {
  const response = await uploadResponse(user, fields);
  expect(response.status).toBe(201);
  const body = artifactEnvelopeSchema.parse(await response.json());
  return { id: body.artifact.id, folderId: body.artifact.folderId ?? null };
}

function moveArtifact(user: SignedInUser, id: string, folderId: string | null): Promise<Response> {
  return fetch(`${baseUrlOf()}/api/v1/artifacts/${id}/folder`, {
    method: "PATCH",
    headers: authHeaders(user, true),
    body: JSON.stringify({ folderId }),
  });
}

async function listArtifacts(user: SignedInUser, view: "mine" | "org", folder?: string): Promise<{ items: Array<{ id: string; folderId?: string | null }> }> {
  const response = await listArtifactsResponse(user, view, folder);
  expect(response.status).toBe(200);
  return response.json() as Promise<{ items: Array<{ id: string; folderId?: string | null }> }>;
}

function listArtifactsResponse(user: SignedInUser, view: "mine" | "org", folder?: string): Promise<Response> {
  const query = new URLSearchParams({ view });
  if (folder !== undefined) query.set("folder", folder);
  return fetch(`${baseUrlOf()}/api/v1/artifacts?${query.toString()}`, { headers: authHeaders(user) });
}

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  return apiErrorSchema.parse(await response.json()).error;
}

let activeBaseUrl = "";

function baseUrlOf(): string {
  return activeBaseUrl;
}
