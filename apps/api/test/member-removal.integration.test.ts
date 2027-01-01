import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Logger, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { createInvitationToken, hashInvitationToken } from "../src/auth/invitation-token.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { EMAIL_SENDER, type EmailSender, type OutboundEmail } from "../src/mail/email-sender.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { ArtifactsRepository } from "../src/database/index.js";
import { ArtifactsService } from "../src/services/artifacts.service.js";
import { BLOB_STORE, BlobNotFoundError, BlobStoreUnavailableError, type BlobStore } from "../src/storage/index.js";
import { createSessionApiKey, TEST_AUTH_SECRET } from "./auth-session.js";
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
  trustedProxies: ["127.0.0.1"],
  shareTokenKey: "member-removal-share-token-key-32",
  turnstileSecret: null,
  google: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: false,
};

const sent: OutboundEmail[] = [];
let failSend = false;
const sender: EmailSender = {
  async send(message) {
    if (failSend) {
      throw new Error("mailbox rejected the message for someone@example.com");
    }
    sent.push(message);
  },
};

const objects = new Map<string, Uint8Array>();
const openHolds: Array<{ release: () => Promise<void> }> = [];
const failKeys = new Set<string>();
const ambiguousKeys = new Set<string>();
const deletedKeys: string[] = [];
const deleteGate: { key: string | null; entered: (() => void) | null; release: Promise<void> | null } = {
  key: null,
  entered: null,
  release: null,
};
const storageWatch: { ownerUserId: string | null; removedUserId: string | null; organizationId: string | null } = {
  ownerUserId: null,
  removedUserId: null,
  organizationId: null,
};
let earlyStorage: string | null = null;

describe("member removal", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let prisma: PrismaClient;
  let app: INestApplication;
  let baseUrl = "";
  let sequence = 0;

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
    await prisma.$connect();
    app = await createApp();
    await seedLocalIdentities(app.get(PrismaService));
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (address === null || typeof address === "string") {
      throw new Error("The test server did not bind a port.");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await Promise.all(openHolds.map((held) => held.release()));
    await app?.close();
    await prisma?.$disconnect();
    if (isolated) {
      await dropIsolatedDatabase(isolated);
    }
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("refuses the people who cannot remove a member", async () => {
    const ada = await owner("authz");
    const bea = await addMember(ada, "Bea Member");
    const other = await owner("elsewhere");
    const preview = await getJson(`/organization/members/${bea.memberId}/removal-preview`, ada.cookie);
    expect(preview.response.status).toBe(200);
    expect(preview.body.member).toEqual({ id: bea.memberId, name: "Bea Member" });
    expect(preview.body.artifacts).toEqual({ total: 0, private: 0, orgShared: 0, withPublicLink: 0, deleting: 0 });
    expect(await auditCount(ada.organizationId)).toBe(0);

    const crossPreview = await getJson(`/organization/members/${bea.memberId}/removal-preview`, other.cookie);
    expect(crossPreview.response.status).toBe(404);
    expect(crossPreview.body.error?.code).toBe("MEMBER_NOT_FOUND");
    const cross = await remove(other.cookie, bea.memberId, { artifacts: "delete" });
    expect(cross.status).toBe(404);
    expect((await cross.json()).error.code).toBe("MEMBER_NOT_FOUND");

    const memberPreview = await getJson(`/organization/members/${ada.memberId}/removal-preview`, bea.cookie);
    expect(memberPreview.response.status).toBe(403);
    expect(memberPreview.body.error?.code).toBe("FORBIDDEN");
    const byMember = await remove(bea.cookie, ada.memberId, { artifacts: "delete" });
    expect(byMember.status).toBe(403);
    expect((await byMember.json()).error.code).toBe("FORBIDDEN");

    const key = await createSessionApiKey(baseUrl, ada.cookie, "removal");
    const byKey = await fetch(`${baseUrl}/api/v1/organization/members/${bea.memberId}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${key.apiKey}`,
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({ artifacts: "delete" }),
    });
    expect(byKey.status).toBe(401);
    expect((await byKey.json()).error.code).toBe("UNAUTHENTICATED");
    const header = await fetch(`${baseUrl}/api/v1/organization/members/${bea.memberId}/removal-preview`, {
      headers: { "x-api-key": key.apiKey, cookie: ada.cookie },
    });
    expect(header.status).toBe(401);

    const origin = await fetch(`${baseUrl}/api/v1/organization/members/${bea.memberId}`, {
      method: "DELETE",
      headers: {
        cookie: ada.cookie,
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ artifacts: "delete" }),
    });
    expect(origin.status).toBe(403);
    expect((await origin.json()).error.code).toBe("FORBIDDEN");

    const self = await remove(ada.cookie, ada.memberId, { artifacts: "delete" });
    expect(self.status).toBe(403);
    const coOwner = await addMember(ada, "Co Owner");
    await prisma.member.update({ where: { id: coOwner.memberId }, data: { role: "owner" } });
    const ownerTarget = await remove(ada.cookie, coOwner.memberId, { artifacts: "delete" });
    expect(ownerTarget.status).toBe(403);
    expect((await ownerTarget.json()).error.code).toBe("FORBIDDEN");

    const missingChoice = await remove(ada.cookie, bea.memberId, {});
    expect(missingChoice.status).toBe(400);
    expect((await missingChoice.json()).error.code).toBe("INVALID_REQUEST");
    const selfRecipient = await remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: bea.memberId,
      privateArtifacts: "keep_private",
    });
    expect(selfRecipient.status).toBe(400);
    const foreignRecipient = await remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: other.memberId,
      privateArtifacts: "keep_private",
    });
    expect(foreignRecipient.status).toBe(400);
    expect((await foreignRecipient.json()).error.code).toBe("INVALID_REQUEST");
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
  });

  it("transfers artifacts and keeps public links working for the new holder", async () => {
    sent.length = 0;
    const ada = await owner("transfer");
    const bea = await addMember(ada, "Bea Member");
    const cara = await addMember(ada, "Cara Member");
    const privateId = await upload(bea.cookie, "private.html", "<p>private</p>");
    const sharedId = await upload(bea.cookie, "shared.html", "<p>shared</p>");
    const linkedId = await upload(bea.cookie, "linked.html", "<p>linked</p>");
    const shared = await sendJson("PATCH", `/artifacts/${sharedId}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    });
    expect(shared.status).toBe(200);
    const link = await sendJson("POST", `/artifacts/${linkedId}/share`, bea.cookie, { password: "link-password-1" });
    expect(link.status).toBe(200);
    const shareUrl = String(link.body.share?.shareUrl ?? "");
    const token = shareUrl.split("/").pop() ?? "";
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: linkedId } });
    const deletesBefore = deletedKeys.length;

    const removed = await remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: cara.memberId,
      privateArtifacts: "keep_private",
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({
      removed: true,
      artifacts: { action: "transfer", count: 3, recipientMemberId: cara.memberId },
    });
    expect(deletedKeys.length).toBe(deletesBefore);

    const rows = await prisma.artifact.findMany({ where: { id: { in: [privateId, sharedId, linkedId] } } });
    expect(rows.map((row) => row.creatorUserId)).toEqual([cara.userId, cara.userId, cara.userId]);
    expect(rows.find((row) => row.id === privateId)?.accessType).toBe("private");
    expect(rows.find((row) => row.id === sharedId)?.accessType).toBe("org_shared");
    const linked = rows.find((row) => row.id === linkedId);
    expect(linked?.shareTokenHash).toBe(before.shareTokenHash);
    expect(linked?.sharePasswordHash).toBe(before.sharePasswordHash);

    const unlock = await sendJson("POST", `/public/artifacts/${linkedId}/${token}/unlock`, undefined, { password: "link-password-1" });
    expect(unlock.status).toBe(200);
    const grant = String(unlock.body.grant?.token ?? "");
    const opened = await fetch(`${baseUrl}/api/v1/public/artifacts/${linkedId}/${token}`, {
      headers: { "x-factrove-share-grant": grant },
    });
    expect(opened.status).toBe(200);

    const revoked = await sendJson("DELETE", `/artifacts/${linkedId}/share`, cara.cookie, undefined);
    expect(revoked.status).toBe(200);
    expect(revoked.body.share?.shared).toBe(false);
    const gone = await fetch(`${baseUrl}/api/v1/public/artifacts/${linkedId}/${token}`);
    expect(gone.status).toBe(404);
    const former = await sendJson("DELETE", `/artifacts/${privateId}/share`, bea.cookie, undefined);
    expect(former.status).toBe(403);

    const toBea = sent.filter((message) => message.to === bea.email && message.purpose === "Member removal");
    const toCara = sent.filter((message) => message.to === cara.email && message.purpose === "Artifact transfer");
    expect(toBea).toHaveLength(1);
    expect(toCara).toHaveLength(1);
    expect(toCara[0]?.text).toContain("Ada Owner removed Bea Member from transfer");
    expect(toCara[0]?.text).toContain("transferred 3 artifacts to you.");
    expect(toBea[0]?.text).toContain("You were removed from");
    expect(toBea[0]?.text).toContain("transferred to Cara Member.");
    const audit = await latestAudit(ada.organizationId);
    expect(audit.action).toBe("transfer");
    expect(audit.private_artifacts).toBe("keep_private");
    expect(audit.recipient_member_id).toBe(cara.memberId);
    expect(audit.artifact_ids.sort()).toEqual([privateId, sharedId, linkedId].sort());
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).toBeNull();
  });

  it("can share the transferred private artifacts with the organization", async () => {
    const ada = await owner("shareall");
    const bea = await addMember(ada, "Bea Member");
    const privateId = await upload(bea.cookie, "note.html", "<p>note</p>");
    const sharedId = await upload(bea.cookie, "spec.html", "<p>spec</p>");
    expect((await sendJson("PATCH", `/artifacts/${sharedId}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    })).status).toBe(200);
    const removed = await remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: ada.memberId,
      privateArtifacts: "share_with_org",
    });
    expect(removed.status).toBe(200);
    const rows = await prisma.artifact.findMany({ where: { id: { in: [privateId, sharedId] } } });
    expect(rows.every((row) => row.creatorUserId === ada.userId && row.accessType === "org_shared")).toBe(true);
    const audit = await latestAudit(ada.organizationId);
    expect(audit.private_artifacts).toBe("share_with_org");
    expect(audit.recipient_member_id).toBe(ada.memberId);
  });

  it("deletes stored objects after the removal commits", async () => {
    sent.length = 0;
    const ada = await owner("delete");
    const bea = await addMember(ada, "Bea Member");
    const first = await upload(bea.cookie, "one.html", "<p>one</p>");
    const second = await upload(bea.cookie, "two.html", "<p>two</p>");
    const link = await sendJson("POST", `/artifacts/${first}/share`, bea.cookie, undefined);
    expect(link.status).toBe(200);
    const token = String(link.body.share?.shareUrl ?? "").split("/").pop() ?? "";
    const firstKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: first } })).objectKey;
    const secondKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: second } })).objectKey;
    earlyStorage = null;
    storageWatch.ownerUserId = ada.userId;
    storageWatch.removedUserId = bea.userId;
    storageWatch.organizationId = ada.organizationId;
    const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    storageWatch.ownerUserId = null;
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({
      removed: true,
      artifacts: { action: "delete", count: 2, failedToDelete: 0, supportEmail: "library@example.com" },
    });
    expect(await prisma.artifact.findMany({ where: { id: { in: [first, second] } } })).toEqual([]);
    expect(earlyStorage).toBeNull();
    expect(objects.has(firstKey)).toBe(false);
    expect(objects.has(secondKey)).toBe(false);
    const missing = await fetch(`${baseUrl}/api/v1/public/artifacts/${first}/${token}`);
    expect(missing.status).toBe(404);
    const audit = await latestAudit(ada.organizationId);
    expect(audit.action).toBe("delete");
    expect(audit.artifact_ids.sort()).toEqual([first, second].sort());
    expect(audit.deleted_artifact_ids.sort()).toEqual([first, second].sort());
    const notice = sent.filter((message) => message.to === bea.email && message.purpose === "Member removal");
    expect(notice).toHaveLength(1);
    expect(notice[0]?.text).toContain("Your 2 artifacts were deleted.");
    expect(sent.filter((message) => message.purpose === "Artifact transfer")).toHaveLength(0);
    const roster = await getJson("/organization/members", ada.cookie);
    expect(roster.body.members?.map((member) => member.id)).toEqual([ada.memberId]);
  });

  it("keeps an artifact whose stored object cannot be deleted", async () => {
    const errors: string[] = [];
    const log = Logger.prototype.error;
    Logger.prototype.error = function (message: unknown) {
      errors.push(String(message));
      return this;
    };
    try {
      const ada = await owner("storage");
      const bea = await addMember(ada, "Bea Member");
      const kept = await upload(bea.cookie, "kept.html", "<p>kept</p>");
      const gone = await upload(bea.cookie, "gone.html", "<p>gone</p>");
      const keptKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: kept } })).objectKey;
      const link = await sendJson("POST", `/artifacts/${kept}/share`, bea.cookie, undefined);
      expect(link.status).toBe(200);
      const token = String(link.body.share?.shareUrl ?? "").split("/").pop() ?? "";
      failKeys.add(keptKey);
      const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
      failKeys.delete(keptKey);
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({
        removed: true,
        artifacts: { action: "delete", count: 2, failedToDelete: 1, supportEmail: "library@example.com" },
      });
      const row = await prisma.artifact.findUnique({ where: { id: kept } });
      expect(row?.creatorUserId).toBe(ada.userId);
      expect(row?.accessType).toBe("private");
      expect(row?.shareToken).toBeNull();
      expect(row?.shareTokenHash).toBeNull();
      expect(row?.sharePasswordHash).toBeNull();
      expect(objects.has(keptKey)).toBe(true);
      expect((await fetch(`${baseUrl}/api/v1/public/artifacts/${kept}/${token}`)).status).toBe(404);
      expect(await prisma.artifact.findUnique({ where: { id: gone } })).toBeNull();
      const audit = await latestAudit(ada.organizationId);
      expect(audit.artifact_ids.sort()).toEqual([kept, gone].sort());
      expect(audit.deleted_artifact_ids).toEqual([gone]);
      const line = errors.find((entry) => entry.includes(ada.organizationId) && entry.includes(kept));
      expect(line).toBe(`Artifact delete failed for organization ${ada.organizationId} artifact ${kept}.`);
      expect(line).not.toContain("example.com");
      expect(line).not.toContain(keptKey);
    } finally {
      Logger.prototype.error = log;
      failKeys.clear();
    }
  });

  it("keeps a claimed artifact with the owner when removal cannot tell whether storage deleted it", async () => {
    const ada = await owner("crashed");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "public.html", "<p>public</p>");
    const link = await sendJson("POST", `/artifacts/${id}/share`, bea.cookie, undefined);
    expect(link.status).toBe(200);
    const token = String(link.body.share?.shareUrl ?? "").split("/").pop() ?? "";
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    ambiguousKeys.add(key);
    try {
      const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
      expect(removed.status).toBe(200);
      expect((await removed.json()).artifacts.failedToDelete).toBe(1);
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id } });
      expect(row.creatorUserId).toBe(ada.userId);
      expect(row.accessType).toBe("private");
      expect(row.shareToken).toBeNull();
      expect(row.deletionClaim).toBeTruthy();
      const listed = await sendJson("GET", "/artifacts?view=mine", ada.cookie, undefined);
      expect(JSON.stringify(listed.body)).not.toContain(id);
      expect((await fetch(`${baseUrl}/api/v1/public/artifacts/${id}/${token}`)).status).toBe(404);
      await expect(prisma.organization.delete({ where: { id: ada.organizationId } })).rejects.toThrow(/artifact/i);
      ambiguousKeys.delete(key);
      const finished = await deleteArtifact(ada.cookie, id);
      expect(finished.status).toBe(204);
      expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
    } finally {
      ambiguousKeys.delete(key);
    }
  });

  it("leaves the removal committed when email sending fails, and skips artifact wording when there are none", async () => {
    const errors: string[] = [];
    const log = Logger.prototype.error;
    Logger.prototype.error = function (message: unknown) {
      errors.push(String(message));
      return this;
    };
    sent.length = 0;
    failSend = true;
    try {
      const ada = await owner("mail");
      const bea = await addMember(ada, "Bea Member");
      const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
      expect(removed.status).toBe(200);
      expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).toBeNull();
      expect(sent.filter((message) => message.purpose === "Member removal" || message.purpose === "Artifact transfer")).toHaveLength(0);
      const removalLogs = errors.filter((entry) => entry.startsWith("Removal email failed"));
      expect(removalLogs).toEqual([`Removal email failed for organization ${ada.organizationId} member ${bea.memberId}.`]);
      expect(removalLogs.join("\n")).not.toContain(bea.email);
    } finally {
      failSend = false;
      Logger.prototype.error = log;
    }

    sent.length = 0;
    const ada = await owner("empty");
    const bea = await addMember(ada, "Bea Member");
    const removed = await remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: ada.memberId,
      privateArtifacts: "keep_private",
    });
    expect(removed.status).toBe(200);
    const notice = sent.find((message) => message.to === bea.email && message.purpose === "Member removal");
    expect(notice?.text).toContain("You were removed from");
    expect(notice?.text.toLowerCase()).not.toContain("artifact");
    const recipientMail = sent.filter((message) => message.to === ada.email && message.purpose === "Artifact transfer");
    expect(recipientMail).toHaveLength(1);
    expect(recipientMail[0]?.text).toContain("transferred 0 artifacts to you.");
  });

  it("rolls back the removal when the artifact move or the audit write fails", async () => {
    const ada = await owner("rollback");
    const bea = await addMember(ada, "Bea Member");
    const artifactId = await upload(bea.cookie, "stay.html", "<p>stay</p>");
    await prisma.$executeRaw`
      CREATE OR REPLACE FUNCTION factrove_fail_reassign() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.creator_user_id IS DISTINCT FROM OLD.creator_user_id THEN
          RAISE EXCEPTION 'reassign failed';
        END IF;
        RETURN NEW;
      END;
      $$
    `;
    await prisma.$executeRaw`
      CREATE TRIGGER factrove_fail_reassign
      BEFORE UPDATE ON artifact
      FOR EACH ROW EXECUTE FUNCTION factrove_fail_reassign()
    `;
    try {
      const moved = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
      expect(moved.status).toBe(500);
      expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).creatorUserId).toBe(bea.userId);
      expect(await auditCount(ada.organizationId)).toBe(0);
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS factrove_fail_reassign ON artifact`;
    }

    await prisma.$executeRaw`
      CREATE OR REPLACE FUNCTION factrove_fail_removal_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'audit write failed';
      END;
      $$
    `;
    await prisma.$executeRaw`
      CREATE TRIGGER factrove_fail_removal_audit
      BEFORE INSERT ON member_removal_audit
      FOR EACH ROW EXECUTE FUNCTION factrove_fail_removal_audit()
    `;
    try {
      const audited = await remove(ada.cookie, bea.memberId, {
        artifacts: "transfer",
        recipientMemberId: ada.memberId,
        privateArtifacts: "keep_private",
      });
      expect(audited.status).toBe(500);
      expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).creatorUserId).toBe(bea.userId);
      expect(await auditCount(ada.organizationId)).toBe(0);
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS factrove_fail_removal_audit ON member_removal_audit`;
    }
  });

  it("waits for an in-flight organization lock and still accepts a new member", async () => {
    const ada = await owner("accept");
    const bea = await addMember(ada, "Bea Member");
    const guest = await register({ email: nextEmail("guest"), password: "password-123", name: "Gus Guest" });
    await verify(guest.userId);
    const created = await sendJson("POST", "/organization/invitations", ada.cookie, { email: guest.email });
    expect(created.status).toBe(201);
    const token = createInvitationToken();
    await prisma.$executeRaw`
      UPDATE invitation
      SET "tokenHash" = ${hashInvitationToken(token)}
      WHERE id = ${created.body.invitation?.id}
    `;
    const held = await holdOrganization(ada.organizationId);
    const removal = remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    const accepted = sendJson("POST", "/invitations/accept", guest.cookie, { token });
    await waitForOrganizationLockWaiters(1);
    await held.release();
    const [removed, joined] = await Promise.all([removal, accepted]);
    expect(removed.status).toBe(200);
    expect(joined.status).toBe(200);
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).toBeNull();
    expect(await prisma.member.findFirst({ where: { userId: guest.userId, organizationId: ada.organizationId } })).not.toBeNull();
  });

  it("refuses a recipient who was removed, and lets one of two owners remove a member", async () => {
    const ada = await owner("race");
    const second = await addMember(ada, "Second Owner");
    await prisma.member.update({ where: { id: second.memberId }, data: { role: "owner" } });
    const recipient = await addMember(ada, "Recipient");
    const member = await addMember(ada, "Leaving");
    const gone = await remove(ada.cookie, recipient.memberId, { artifacts: "delete" });
    expect(gone.status).toBe(200);
    const stale = await remove(second.cookie, member.memberId, {
      artifacts: "transfer",
      recipientMemberId: recipient.memberId,
      privateArtifacts: "keep_private",
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("MEMBER_CHANGED");
    expect(await prisma.member.findUnique({ where: { id: member.memberId } })).not.toBeNull();

    const [first, other] = await Promise.all([
      remove(ada.cookie, member.memberId, { artifacts: "delete" }),
      remove(second.cookie, member.memberId, { artifacts: "delete" }),
    ]);
    const statuses = [first.status, other.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = first.status === 409 ? first : other;
    expect((await loser.json()).error.code).toBe("MEMBER_CHANGED");
    expect(await prisma.member.findUnique({ where: { id: member.memberId } })).toBeNull();
    expect(await auditCount(ada.organizationId)).toBe(2);
  });

  it("refuses an upload that lands after the membership is gone", async () => {
    const ada = await owner("upload-race");
    const bea = await addMember(ada, "Bea Member");
    const putsBefore = objects.size;
    const held = await holdUser(bea.userId);
    const uploading = upload(bea.cookie, "late.html", "<p>late</p>").catch((error: unknown) => error);
    const started = Date.now();
    while (objects.size === putsBefore && Date.now() - started < 3_000) {
      await delay(20);
    }
    expect(objects.size).toBeGreaterThan(putsBefore);
    await waitForUserLock();
    await held.client.query(`DELETE FROM member WHERE id = $1`, [bea.memberId]);
    await held.commit();
    const result = await uploading;
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toContain("403");
    expect(await prisma.artifact.count({ where: { creatorUserId: bea.userId, organizationId: ada.organizationId } })).toBe(0);
    expect(objects.size).toBe(putsBefore);
  });

  it("does not let an in-flight edit change an artifact after the creator moves", async () => {
    const ada = await owner("inflight");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "note.html", "<p>note</p>");
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    const held = await holdArtifact(id);
    const renaming = sendJson("PATCH", `/artifacts/${id}/name`, bea.cookie, { name: "Changed" });
    await waitForArtifactLock();
    await held.client.query(`UPDATE artifact SET creator_user_id = $2 WHERE id = $1::uuid`, [id, ada.userId]);
    await held.commit();
    const renamed = await renaming;
    expect(renamed.status).toBe(404);
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    expect(row.name).toBe(before.name);
    expect(row.creatorUserId).toBe(ada.userId);
    expect(objects.has(before.objectKey)).toBe(true);
  });

  it("does not delete the stored object when the creator changed before the claim", async () => {
    const ada = await owner("claim");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "keep.html", "<p>keep</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    const deletesBefore = deletedKeys.length;
    const held = await holdArtifact(id);
    const deleting = deleteArtifact(bea.cookie, id);
    await waitForArtifactLock();
    await held.client.query(`UPDATE artifact SET creator_user_id = $2 WHERE id = $1::uuid`, [id, ada.userId]);
    await held.commit();
    const removed = await deleting;
    expect(removed.status).toBe(404);
    expect(deletedKeys.length).toBe(deletesBefore);
    expect(objects.has(key)).toBe(true);
    expect((await prisma.artifact.findUnique({ where: { id } }))?.creatorUserId).toBe(ada.userId);
  });

  it("does not publish a replacement or a public link after the creator moves", async () => {
    const ada = await owner("writes");
    const bea = await addMember(ada, "Bea Member");
    const sharedId = await upload(bea.cookie, "link.html", "<p>link</p>");
    const sharingHeld = await holdArtifact(sharedId);
    const sharing = sendJson("POST", `/artifacts/${sharedId}/share`, bea.cookie, undefined);
    await waitForArtifactLock();
    await sharingHeld.client.query(`UPDATE artifact SET creator_user_id = $2 WHERE id = $1::uuid`, [sharedId, ada.userId]);
    await sharingHeld.commit();
    const shared = await sharing;
    expect(shared.status).toBe(404);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: sharedId } })).shareToken).toBeNull();

    const id = await upload(bea.cookie, "note.html", "<p>note</p>");
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    const held = await holdArtifact(id);
    const replacing = replaceContent(bea.cookie, id, "<p>next</p>");
    await waitForArtifactLock();
    await held.client.query(`UPDATE artifact SET creator_user_id = $2 WHERE id = $1::uuid`, [id, ada.userId]);
    await held.commit();
    const replaced = await replacing;
    expect(replaced.status).not.toBe(200);
    const afterReplace = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    expect(afterReplace.objectKey).toBe(before.objectKey);
    expect(afterReplace.contentRevision).toBe(before.contentRevision);
    expect(new TextDecoder().decode(objects.get(before.objectKey))).toBe("<p>note</p>");
  });

  it("does not transfer a claimed artifact or clear its claim while storage is unfinished", async () => {
    const ada = await owner("claim-first");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "claimed.html", "<p>claimed</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    deleteGate.key = key;
    deleteGate.entered = entered;
    deleteGate.release = releasePromise;
    const deleting = deleteArtifact(bea.cookie, id);
    await enteredPromise;
    const tokenWhileStalled = await claimToken(id);
    expect(tokenWhileStalled).toBeTruthy();
    const transfer = remove(ada.cookie, bea.memberId, {
      artifacts: "transfer",
      recipientMemberId: ada.memberId,
      privateArtifacts: "keep_private",
    });
    const second = deleteArtifact(bea.cookie, id);
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      const member = await prisma.member.findUnique({ where: { id: bea.memberId } });
      if (!member) {
        break;
      }
      await delay(20);
    }
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).toBeNull();
    expect(await claimToken(id)).toBe(tokenWhileStalled);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).creatorUserId).toBe(bea.userId);
    expect(objects.has(key)).toBe(true);
    release();
    const [removed, retried, finished] = await Promise.all([transfer, second, deleting]);
    deleteGate.key = null;
    deleteGate.entered = null;
    deleteGate.release = null;
    expect(removed.status).toBe(200);
    expect(retried.status).not.toBe(500);
    // The creator's delete claimed the row, then the removal dropped that
    // membership. The finish statement refuses a caller who is no longer a
    // member when the row is still there. The removal finishes the claim.
    expect([204, 404]).toContain(finished.status);
    expect(objects.has(key)).toBe(false);
    expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
    expect((await latestAudit(ada.organizationId)).deleted_artifact_ids).toContain(id);
  });

  it("records a deletion before the next stored object is removed", async () => {
    const ada = await owner("audit-step");
    const bea = await addMember(ada, "Bea Member");
    const first = await upload(bea.cookie, "a.html", "<p>a</p>");
    const second = await upload(bea.cookie, "b.html", "<p>b</p>");
    const ordered = [first, second].sort();
    const earlier = ordered[0] ?? first;
    const later = ordered[1] ?? second;
    const laterKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: later } })).objectKey;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    deleteGate.key = laterKey;
    deleteGate.entered = entered;
    deleteGate.release = releasePromise;
    const pending = remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    await enteredPromise;
    const mid = await latestAudit(ada.organizationId);
    expect(mid.deleted_artifact_ids).toContain(earlier);
    expect(mid.deleted_artifact_ids).not.toContain(later);
    release();
    const removed = await pending;
    deleteGate.key = null;
    deleteGate.entered = null;
    deleteGate.release = null;
    expect(removed.status).toBe(200);
    const done = await latestAudit(ada.organizationId);
    expect(done.deleted_artifact_ids.sort()).toEqual([earlier, later].sort());
  });

  it("rejects a removal when the artifact set changed after the preview", async () => {
    const ada = await owner("version");
    const bea = await addMember(ada, "Bea Member");
    const preview = await getJson(`/organization/members/${bea.memberId}/removal-preview`, ada.cookie);
    expect(preview.response.status).toBe(200);
    await upload(bea.cookie, "extra.html", "<p>extra</p>");
    const stale = await remove(ada.cookie, bea.memberId, { artifacts: "delete", version: preview.body.version });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("MEMBER_CHANGED");
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
    const again = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    expect(again.status).toBe(200);
  });

  it("does not deadlock a transfer to an owner who is sending an invitation", async () => {
    const ada = await owner("deadlock");
    const other = await addMember(ada, "Other Owner");
    await prisma.member.update({ where: { id: other.memberId }, data: { role: "owner" } });
    const member = await addMember(ada, "Leaving");
    const artifactId = await upload(member.cookie, "leaving.html", "<p>leaving</p>");
    const held = await holdUser(other.userId);
    const inviting = sendJson("POST", "/organization/invitations", other.cookie, { email: nextEmail("invitee") });
    const transferring = remove(ada.cookie, member.memberId, {
      artifacts: "transfer",
      recipientMemberId: other.memberId,
      privateArtifacts: "keep_private",
    });
    await waitForUserLock(2);
    await held.release();
    const [invited, removed] = await Promise.all([inviting, transferring]);
    expect(removed.status).toBe(200);
    expect(invited.status).toBe(201);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).creatorUserId).toBe(other.userId);
  });

  it("does not deadlock removal with a legacy key's first use", async () => {
    const ada = await owner("bind-lock");
    const bea = await addMember(ada, "Bea Member");
    await upload(bea.cookie, "bound.html", "<p>bound</p>");
    const key = await createSessionApiKey(baseUrl, bea.cookie, "bea-bind");
    await prisma.$executeRaw`
      UPDATE apikey
      SET metadata = ${JSON.stringify({ createdByUserId: bea.userId })}
      WHERE id = ${key.keyId}
    `;
    const held = await holdUser(bea.userId);
    const using = fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    const removing = remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    await waitForUserLock(2);
    await held.release();
    const [used, removed] = await Promise.all([using, removing]);
    expect(removed.status).toBe(200);
    expect([200, 401]).toContain(used.status);
    const stored = await prisma.apikey.findUniqueOrThrow({ where: { id: key.keyId } });
    expect(stored.key.startsWith("invalidated:")).toBe(true);
    const again = await fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    expect(again.status).toBe(401);
  });

  it("does not return a new public link from a revoke that lost the creator", async () => {
    const ada = await owner("revoke-race");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "link.html", "<p>link</p>");
    const shared = await sendJson("POST", `/artifacts/${id}/share`, bea.cookie, undefined);
    expect(shared.status).toBe(200);
    const held = await holdArtifact(id);
    const revoking = sendJson("DELETE", `/artifacts/${id}/share`, bea.cookie, undefined);
    await waitForArtifactLock();
    const replacement = `recipient-token-${randomUUID()}`;
    await held.client.query(
      `UPDATE artifact
       SET creator_user_id = $2,
           share_token = $3,
           share_token_hash = $4,
           share_password_hash = NULL
       WHERE id = $1::uuid`,
      [id, ada.userId, replacement, randomUUID().replaceAll("-", "")],
    );
    await held.commit();
    const revoked = await revoking;
    expect(revoked.status).toBe(404);
    expect(JSON.stringify(revoked.body)).not.toContain(replacement);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id } })).shareToken).toBe(replacement);
  });

  it("invalidates a double-encoded API key and does not revive it", async () => {
    const ada = await owner("wrapped-key");
    const bea = await addMember(ada, "Bea Member");
    const key = await createSessionApiKey(baseUrl, bea.cookie, "bea-wrapped");
    const wrapped = JSON.stringify(JSON.stringify({ createdByUserId: bea.userId }));
    await prisma.$executeRaw`
      UPDATE apikey
      SET metadata = ${wrapped}
      WHERE id = ${key.keyId}
    `;
    const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    expect(removed.status).toBe(200);
    const stored = await prisma.apikey.findUniqueOrThrow({ where: { id: key.keyId } });
    expect(stored.enabled).toBe(false);
    expect(stored.key.startsWith("invalidated:")).toBe(true);
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: ada.organizationId,
        userId: bea.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const after = await fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    expect(after.status).toBe(401);
  });

  it("records a removal when a later delete finishes a stale claim", async () => {
    const ada = await owner("stale-claim");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "stale.html", "<p>stale</p>");
    const auditId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO member_removal_audit (
        id, organization_id, actor_user_id, actor_member_id, removed_user_id, removed_member_id,
        action, artifact_ids, deleted_artifact_ids, artifact_count
      )
      VALUES (
        ${auditId}::uuid, ${ada.organizationId}, ${ada.userId}, ${ada.memberId}, ${bea.userId}, ${bea.memberId},
        'delete', ARRAY[${id}]::text[], ARRAY[]::text[], 1
      )
    `;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'stuck',
          deletion_claimed_at = CURRENT_TIMESTAMP - INTERVAL '2 minutes'
      WHERE id = ${id}::uuid
    `;
    await prisma.$executeRaw`
      INSERT INTO artifact_deletion_audit (artifact_id, audit_id)
      VALUES (${id}::uuid, ${auditId}::uuid)
    `;
    const deleted = await deleteArtifact(bea.cookie, id);
    expect(deleted.status).toBe(204);
    const rows = await prisma.$queryRaw<Array<{ deleted_artifact_ids: string[] }>>`
      SELECT deleted_artifact_ids
      FROM member_removal_audit
      WHERE id = ${auditId}::uuid
    `;
    expect(rows[0]?.deleted_artifact_ids).toContain(id);
  });

  it("does not let a rename clear a live deletion claim", async () => {
    const ada = await owner("fresh-claim");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "fresh.html", "<p>fresh</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'live',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    const renamed = await sendJson("PATCH", `/artifacts/${id}/name`, bea.cookie, { name: "Later" });
    expect(renamed.status).toBe(404);
    expect(await claimToken(id)).toBe("live");
    expect(objects.has(key)).toBe(true);
  });

  it("refuses an upload when the membership was replaced", async () => {
    const ada = await owner("reupload");
    const bea = await addMember(ada, "Bea Member");
    const key = await createSessionApiKey(baseUrl, bea.cookie, "bea-upload");
    const putsBefore = objects.size;
    const held = await holdUser(bea.userId);
    const uploading = uploadWithKey(key.apiKey, "late.html", "<p>late</p>").catch((error: unknown) => error);
    const started = Date.now();
    while (objects.size === putsBefore && Date.now() - started < 3_000) {
      await delay(20);
    }
    expect(objects.size).toBeGreaterThan(putsBefore);
    await waitForUserLock();
    const replacement = randomUUID();
    await held.client.query(`DELETE FROM member WHERE id = $1`, [bea.memberId]);
    await held.client.query(
      `INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
       VALUES ($1, $2, $3, 'member', CURRENT_TIMESTAMP)`,
      [replacement, ada.organizationId, bea.userId],
    );
    await held.client.query(
      `UPDATE apikey
       SET metadata = $2
       WHERE id = $1`,
      [key.keyId, JSON.stringify({ createdByUserId: bea.userId, createdByMemberId: replacement })],
    );
    await held.commit();
    const result = await uploading;
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toContain("403");
    expect(await prisma.artifact.count({ where: { creatorUserId: bea.userId, organizationId: ada.organizationId } })).toBe(0);
    expect(objects.size).toBe(putsBefore);
  });

  it("rejects removal when a public link appears after the preview", async () => {
    const ada = await owner("link-version");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "soon.html", "<p>soon</p>");
    const preview = await getJson(`/organization/members/${bea.memberId}/removal-preview`, ada.cookie);
    expect(preview.response.status).toBe(200);
    const shared = await sendJson("POST", `/artifacts/${id}/share`, bea.cookie, undefined);
    expect(shared.status).toBe(200);
    const stale = await remove(ada.cookie, bea.memberId, { artifacts: "delete", version: preview.body.version });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("MEMBER_CHANGED");
    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
  });

  it("locks both organizations before the artifact when a share can move it", async () => {
    const ada = await owner("cross-org");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "move.html", "<p>move</p>");
    const otherOrg = randomUUID();
    await prisma.organization.create({
      data: { id: otherOrg, name: "Other library", slug: otherOrg, createdAt: new Date() },
    });
    await prisma.artifact.update({ where: { id }, data: { organizationId: otherOrg } });
    const firstOrg = [ada.organizationId, otherOrg].sort()[0] ?? ada.organizationId;
    const held = await holdOrganization(firstOrg);
    const sharing = sendJson("PATCH", `/artifacts/${id}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    });
    await waitForOrganizationLockWaiters(1);
    await held.client.query(`SET LOCAL lock_timeout = '2s'`);
    await held.client.query(`SELECT id FROM artifact WHERE id = $1::uuid FOR UPDATE`, [id]);
    await held.release();
    const shared = await sharing;
    expect(shared.status).toBe(200);
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    expect(row.organizationId).toBe(ada.organizationId);
    expect(row.accessType).toBe("org_shared");
  });

  // Both requests queue on row locks, so each case fixes which transaction commits first.
  // A removal preview counts access, so a make-private that commits first makes it stale.
  it.each([
    { artifacts: "transfer", first: "removal" },
    { artifacts: "transfer", first: "make-private" },
    { artifacts: "delete", first: "removal" },
    { artifacts: "delete", first: "make-private" },
  ] as const)("orders make-private against a member removal ($artifacts, $first first)", async ({ artifacts, first }) => {
    const ada = await owner(`private-${artifacts}`);
    const bea = await addMember(ada, "Bea Member");
    const { id, publicPath, shareUrl } = await uploadSharedAndLinked(ada, bea);
    const linked = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    const preview = await getJson(`/organization/members/${bea.memberId}/removal-preview`, ada.cookie);
    expect(preview.response.status).toBe(200);
    const choice = artifacts === "transfer"
      ? { artifacts, recipientMemberId: ada.memberId, privateArtifacts: "keep_private" }
      : { artifacts };
    const startRemoval = () => remove(ada.cookie, bea.memberId, { ...choice, version: preview.body.version });
    const startMakePrivate = () => sendJson("PATCH", `/artifacts/${id}`, bea.cookie, { accessType: "private" });

    const held = await holdArtifact(id);
    let removing: ReturnType<typeof startRemoval>;
    let makingPrivate: ReturnType<typeof startMakePrivate>;
    if (first === "removal") {
      removing = startRemoval();
      // The removal holds the organization and waits for the artifact.
      await waitForArtifactRowLock(1);
      makingPrivate = startMakePrivate();
      await waitForOrganizationRowWaiters(1);
    } else {
      makingPrivate = startMakePrivate();
      // Make-private holds the organization and waits for the artifact.
      await waitForLockQuery("SELECT id FROM artifact WHERE id");
      removing = startRemoval();
      await waitForOrganizationRowWaiters(1);
    }
    await held.release();
    const [removal, madePrivate] = await Promise.all([removing, makingPrivate]);

    if (first === "removal") {
      expect(removal.status).toBe(200);
      expect(madePrivate.status).toBe(404);
      expect(madePrivate.body.error?.code).toBe("ARTIFACT_NOT_FOUND");
    } else {
      expect(madePrivate.status).toBe(200);
      expect(removal.status).toBe(409);
      expect((await removal.json()).error.code).toBe("MEMBER_CHANGED");
      expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).not.toBeNull();
      expect(await auditCount(ada.organizationId)).toBe(0);
      const between = await prisma.artifact.findUniqueOrThrow({ where: { id } });
      expect(between).toMatchObject({
        creatorUserId: bea.userId,
        accessType: "private",
        shareTokenHash: linked.shareTokenHash,
        deletionClaim: null,
      });
      // The owner reads the new preview and removes the member.
      const retried = await remove(ada.cookie, bea.memberId, choice);
      expect(retried.status).toBe(200);
    }

    expect(await prisma.member.findUnique({ where: { id: bea.memberId } })).toBeNull();
    expect(await auditCount(ada.organizationId)).toBe(1);
    const row = await prisma.artifact.findUnique({ where: { id } });
    const publicDetail = await fetch(`${baseUrl}${publicPath}`);
    if (artifacts === "transfer") {
      expect(row).toMatchObject({
        creatorUserId: ada.userId,
        organizationId: ada.organizationId,
        accessType: first === "removal" ? "org_shared" : "private",
        shareToken: linked.shareToken,
        shareTokenHash: linked.shareTokenHash,
        deletionClaim: null,
      });
      expect(publicDetail.status).toBe(200);
      const share = await getJson(`/artifacts/${id}/share`, ada.cookie);
      expect(share.body.share?.shareUrl).toBe(shareUrl);
    } else {
      expect(row).toBeNull();
      expect(publicDetail.status).toBe(404);
    }
    await expectNoMemberAccess(bea, id);
  });

  it.each([
    { first: "share", accessType: "private" },
    { first: "make-private", accessType: "org_shared" },
  ] as const)("orders make-private against an organization share ($first first)", async ({ first, accessType }) => {
    const ada = await owner("private-share");
    const bea = await addMember(ada, "Bea Member");
    const cal = await addMember(ada, "Cal Member");
    const id = await upload(bea.cookie, "both.html", "<p>both</p>");
    const link = await sendJson("POST", `/artifacts/${id}/share`, bea.cookie, undefined);
    expect(link.status).toBe(200);
    const linked = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    const startShare = () => sendJson("PATCH", `/artifacts/${id}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    });
    const startMakePrivate = () => sendJson("PATCH", `/artifacts/${id}`, bea.cookie, { accessType: "private" });

    const held = await holdOrganization(ada.organizationId);
    const winner = first === "share" ? startShare() : startMakePrivate();
    await waitForOrganizationRowWaiters(1);
    const loser = first === "share" ? startMakePrivate() : startShare();
    await waitForOrganizationRowWaiters(2);
    await held.release();
    const results = await Promise.all([winner, loser]);

    expect(results.map((result) => result.status)).toEqual([200, 200]);
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      creatorUserId: bea.userId,
      organizationId: ada.organizationId,
      accessType,
      shareToken: linked.shareToken,
      shareTokenHash: linked.shareTokenHash,
      deletionClaim: null,
    });
    const other = await getJson(`/artifacts/${id}`, cal.cookie);
    expect(other.response.status).toBe(accessType === "org_shared" ? 200 : 404);
  });

  it("does not revive an unbound API key when the member is invited again", async () => {
    const ada = await owner("rekey");
    const bea = await addMember(ada, "Bea Member");
    const key = await createSessionApiKey(baseUrl, bea.cookie, "bea-old");
    await prisma.$executeRaw`
      UPDATE apikey
      SET metadata = ${JSON.stringify({ createdByUserId: bea.userId })}
      WHERE id = ${key.keyId}
    `;
    const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    expect(removed.status).toBe(200);
    const stored = await prisma.apikey.findUniqueOrThrow({ where: { id: key.keyId } });
    expect(stored.enabled).toBe(false);
    expect(stored.key.startsWith("invalidated:")).toBe(true);
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: ada.organizationId,
        userId: bea.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const after = await fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    expect(after.status).toBe(401);
  });

  it("stops the removed member's API key", async () => {
    const ada = await owner("keys");
    const bea = await addMember(ada, "Bea Member");
    const key = await createSessionApiKey(baseUrl, bea.cookie, "bea");
    const before = await fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    expect(before.status).toBe(200);
    const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
    expect(removed.status).toBe(200);
    const after = await fetch(`${baseUrl}/api/v1/artifacts`, { headers: { authorization: `Bearer ${key.apiKey}` } });
    expect(after.status).toBe(401);
    expect((await after.json()).error.code).toBe("UNAUTHENTICATED");
  });

  it("lists pending deletions for an owner and hides a claimed organization share", async () => {
    const ada = await owner("pending-list");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "pending.html", "<p>pending</p>");
    const shared = await sendJson("PATCH", `/artifacts/${id}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    });
    expect(shared.status).toBe(200);
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'pending',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    const again = await sendJson("PATCH", `/artifacts/${id}`, bea.cookie, {
      accessType: "org_shared",
      organizationId: ada.organizationId,
    });
    expect(again.status).toBe(404);
    expect(JSON.stringify(again.body)).not.toContain("pending.html");
    const listed = await getJson("/artifacts?state=deletion_pending", ada.cookie);
    expect(listed.response.status).toBe(200);
    expect(listed.body.items?.map((item) => item.id)).toEqual([id]);
    const memberList = await getJson("/artifacts?state=deletion_pending", bea.cookie);
    expect(memberList.response.status).toBe(403);
    const library = await getJson("/artifacts?view=org", ada.cookie);
    expect(JSON.stringify(library.body)).not.toContain(id);
  });

  it("does not let a creator finish a claim from another organization", async () => {
    const ada = await owner("other-org");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "away.html", "<p>away</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'away',
          deletion_claimed_at = CURRENT_TIMESTAMP,
          access_type = 'private',
          share_token = NULL,
          share_token_hash = NULL,
          share_password_hash = NULL
      WHERE id = ${id}::uuid
    `;
    const otherId = randomUUID();
    await prisma.organization.create({
      data: { id: otherId, name: "Other library", slug: otherId, createdAt: new Date() },
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: otherId,
        userId: bea.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await prisma.session.updateMany({
      where: { userId: bea.userId },
      data: { activeOrganizationId: otherId },
    });
    const denied = await deleteArtifact(bea.cookie, id);
    expect(denied.status).toBe(404);
    expect(await claimToken(id)).toBe("away");
    expect(objects.has(key)).toBe(true);
    const finished = await deleteArtifact(ada.cookie, id);
    expect(finished.status).toBe(204);
    expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
    expect(objects.has(key)).toBe(false);
  });

  it("returns success when another delete finishes the claimed row first", async () => {
    const ada = await owner("two-finish");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "race.html", "<p>race</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'race',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    let enteredCount = 0;
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    let both!: () => void;
    const bothPromise = new Promise<void>((resolve) => {
      both = resolve;
    });
    deleteGate.key = key;
    deleteGate.release = releasePromise;
    deleteGate.entered = () => {
      enteredCount += 1;
      if (enteredCount === 2) {
        both();
      }
    };
    const first = deleteArtifact(ada.cookie, id);
    const started = Date.now();
    while (enteredCount < 1 && Date.now() - started < 3_000) {
      await delay(20);
    }
    expect(enteredCount).toBe(1);
    const second = deleteArtifact(ada.cookie, id);
    await bothPromise;
    release();
    const [left, right] = await Promise.all([first, second]);
    deleteGate.key = null;
    deleteGate.entered = null;
    deleteGate.release = null;
    expect(left.status).toBe(204);
    expect(right.status).toBe(204);
    expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
  });

  it("records every removal that chose a claimed artifact", async () => {
    const ada = await owner("two-audits");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "twice.html", "<p>twice</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    const firstAudit = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO member_removal_audit (
        id, organization_id, actor_user_id, actor_member_id, removed_user_id, removed_member_id,
        action, artifact_ids, deleted_artifact_ids, artifact_count
      )
      VALUES (
        ${firstAudit}::uuid, ${ada.organizationId}, ${ada.userId}, ${ada.memberId}, ${bea.userId}, ${bea.memberId},
        'delete', ARRAY[${id}]::text[], ARRAY[]::text[], 1
      )
    `;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'twice',
          deletion_claimed_at = CURRENT_TIMESTAMP,
          access_type = 'org_shared',
          share_token = 'still-secret',
          share_token_hash = ${`hash-${id}`}
      WHERE id = ${id}::uuid
    `;
    await prisma.$executeRaw`
      INSERT INTO artifact_deletion_audit (artifact_id, audit_id)
      VALUES (${id}::uuid, ${firstAudit}::uuid)
    `;
    failKeys.add(key);
    try {
      const removed = await remove(ada.cookie, bea.memberId, {
        artifacts: "transfer",
        recipientMemberId: ada.memberId,
        privateArtifacts: "keep_private",
      });
      expect(removed.status).toBe(200);
      expect((await removed.json()).artifacts.failedToDelete).toBe(1);
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id } });
      expect(row.deletionClaim).toBe("twice");
      expect(row.accessType).toBe("private");
      expect(row.shareToken).toBeNull();
      expect(row.shareTokenHash).toBeNull();
      expect(row.creatorUserId).toBe(bea.userId);
      const links = await prisma.$queryRaw<Array<{ auditId: string }>>`
        SELECT audit_id::text AS "auditId"
        FROM artifact_deletion_audit
        WHERE artifact_id = ${id}::uuid
        ORDER BY audit_id
      `;
      expect(links).toHaveLength(2);
      expect(links.map((link) => link.auditId)).toContain(firstAudit);
    } finally {
      failKeys.delete(key);
    }
    const finished = await deleteArtifact(ada.cookie, id);
    expect(finished.status).toBe(204);
    const first = await prisma.$queryRaw<Array<{ deleted_artifact_ids: string[] }>>`
      SELECT deleted_artifact_ids FROM member_removal_audit WHERE id = ${firstAudit}::uuid
    `;
    const second = await latestAudit(ada.organizationId);
    expect(first[0]?.deleted_artifact_ids).toContain(id);
    expect(second.deleted_artifact_ids).toContain(id);
    expect(second.action).toBe("transfer");
  });

  it("counts a failed reconciliation read as a failed delete", async () => {
    const errors: string[] = [];
    const log = Logger.prototype.error;
    Logger.prototype.error = function (message: unknown) {
      errors.push(String(message));
      return this;
    };
    const artifacts = app.get(ArtifactsService);
    const original = artifacts.findArtifact.bind(artifacts);
    artifacts.findArtifact = () => Promise.reject(new Error("database read failed for secret@example.com"));
    try {
      const ada = await owner("reconcile");
      const bea = await addMember(ada, "Bea Member");
      const id = await upload(bea.cookie, "read.html", "<p>read</p>");
      const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
      failKeys.add(key);
      const removed = await remove(ada.cookie, bea.memberId, { artifacts: "delete" });
      failKeys.delete(key);
      expect(removed.status).toBe(200);
      expect((await removed.json()).artifacts.failedToDelete).toBe(1);
      const line = errors.find((entry) => entry.includes(ada.organizationId) && entry.includes(id));
      expect(line).toBe(`Artifact delete failed for organization ${ada.organizationId} artifact ${id}.`);
      expect(line).not.toContain("example.com");
      expect(await claimToken(id)).toBeTruthy();
    } finally {
      artifacts.findArtifact = original;
      Logger.prototype.error = log;
      failKeys.clear();
    }
  });

  it("filters pending deletions by type and keeps them inside the caller's organization", async () => {
    const ada = await owner("pending-filter");
    const bea = await addMember(ada, "Bea Member");
    const spec = await upload(ada.cookie, "spec.html", "<p>spec</p>");
    const note = await upload(ada.cookie, "note.html", "<p>note</p>");
    await prisma.artifact.update({ where: { id: spec }, data: { type: "tech_spec" } });
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'pending',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${spec}::uuid OR id = ${note}::uuid
    `;
    const other = await owner("pending-other");
    const foreign = await upload(other.cookie, "foreign.html", "<p>foreign</p>");
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'foreign',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${foreign}::uuid
    `;

    const all = await getJson("/artifacts?state=deletion_pending", ada.cookie);
    expect(all.response.status).toBe(200);
    expect(all.body.items?.map((item) => item.id).sort()).toEqual([note, spec].sort());
    const specs = await getJson("/artifacts?state=deletion_pending&type=tech_spec", ada.cookie);
    expect(specs.response.status).toBe(200);
    expect(specs.body.items?.map((item) => item.id)).toEqual([spec]);
    const notes = await getJson("/artifacts?state=deletion_pending&type=general", ada.cookie);
    expect(notes.response.status).toBe(200);
    expect(notes.body.items?.map((item) => item.id)).toEqual([note]);

    const ownerKey = await createSessionApiKey(baseUrl, ada.cookie, "ada-pending");
    const ownerList = await fetch(`${baseUrl}/api/v1/artifacts?state=deletion_pending&type=tech_spec`, {
      headers: { authorization: `Bearer ${ownerKey.apiKey}` },
    });
    expect(ownerList.status).toBe(200);
    const ownerBody = await ownerList.json() as { items?: Array<{ id: string }> };
    expect(ownerBody.items?.map((item) => item.id)).toEqual([spec]);

    const memberKey = await createSessionApiKey(baseUrl, bea.cookie, "bea-pending");
    const memberList = await fetch(`${baseUrl}/api/v1/artifacts?state=deletion_pending`, {
      headers: { authorization: `Bearer ${memberKey.apiKey}` },
    });
    expect(memberList.status).toBe(403);

    const otherList = await getJson("/artifacts?state=deletion_pending", other.cookie);
    expect(otherList.response.status).toBe(200);
    expect(otherList.body.items?.map((item) => item.id)).toEqual([foreign]);
  });

  it("records an audit link committed while a finisher waits for the artifact", async () => {
    const ada = await owner("link-wait");
    const bea = await addMember(ada, "Bea Member");
    const id = await upload(bea.cookie, "wait.html", "<p>wait</p>");
    const firstAudit = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO member_removal_audit (
        id, organization_id, actor_user_id, actor_member_id, removed_user_id, removed_member_id,
        action, artifact_ids, deleted_artifact_ids, artifact_count
      )
      VALUES (
        ${firstAudit}::uuid, ${ada.organizationId}, ${ada.userId}, ${ada.memberId}, ${bea.userId}, ${bea.memberId},
        'delete', ARRAY[${id}]::text[], ARRAY[]::text[], 1
      )
    `;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'waiting',
          deletion_claimed_at = CURRENT_TIMESTAMP,
          access_type = 'private',
          share_token = NULL,
          share_token_hash = NULL,
          share_password_hash = NULL
      WHERE id = ${id}::uuid
    `;
    await prisma.$executeRaw`
      INSERT INTO artifact_deletion_audit (artifact_id, audit_id)
      VALUES (${id}::uuid, ${firstAudit}::uuid)
    `;
    const held = await holdArtifact(id);
    const artifacts = app.get(ArtifactsService);
    const originalComplete = artifacts.completeDeletion.bind(artifacts);
    const originalNote = artifacts.noteDeleted.bind(artifacts);
    // Removal cleanup must not write the late audit. Only the waiting DELETE can.
    artifacts.completeDeletion = (artifactId, auditId, actor) => {
      if (actor === null) {
        return Promise.resolve("failed");
      }
      return originalComplete(artifactId, auditId, actor);
    };
    artifacts.noteDeleted = () => Promise.resolve();
    try {
      const removing = remove(ada.cookie, bea.memberId, {
        artifacts: "transfer",
        recipientMemberId: ada.memberId,
        privateArtifacts: "keep_private",
      });
      await waitForArtifactRowLock(1);
      const finishing = deleteArtifact(ada.cookie, id);
      await waitForArtifactRowLock(2);
      await held.release();
      const [removed, finished] = await Promise.all([removing, finishing]);
      expect(removed.status).toBe(200);
      expect(finished.status).toBe(204);
    const first = await prisma.$queryRaw<Array<{ deleted_artifact_ids: string[] }>>`
      SELECT deleted_artifact_ids
      FROM member_removal_audit
      WHERE id = ${firstAudit}::uuid
    `;
    const second = await latestAudit(ada.organizationId);
    expect(first[0]?.deleted_artifact_ids).toContain(id);
    expect(second.deleted_artifact_ids).toContain(id);
    expect(second.action).toBe("transfer");
    expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
    } finally {
      artifacts.completeDeletion = originalComplete;
      artifacts.noteDeleted = originalNote;
      await held.release();
    }
  });

  it("returns success when storage fails after another delete removed the row", async () => {
    const ada = await owner("gone-storage");
    const id = await upload(ada.cookie, "gone.html", "<p>gone</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'gone',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    deleteGate.key = key;
    deleteGate.release = releasePromise;
    deleteGate.entered = entered;
    failKeys.add(key);
    try {
      const pending = deleteArtifact(ada.cookie, id);
      await enteredPromise;
      await prisma.$executeRaw`DELETE FROM artifact WHERE id = ${id}::uuid`;
      release();
      const finished = await pending;
      expect(finished.status).toBe(204);
      expect(await prisma.artifact.findUnique({ where: { id } })).toBeNull();
    } finally {
      release();
      deleteGate.key = null;
      deleteGate.entered = null;
      deleteGate.release = null;
      failKeys.delete(key);
    }
  });

  it("does not confirm a foreign artifact by deleting it", async () => {
    const ada = await owner("hidden-delete");
    const id = await upload(ada.cookie, "hidden.html", "<p>hidden</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'hidden',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    const other = await owner("hidden-caller");
    const bea = await addMember(ada, "Bea Member");
    let entered = false;
    deleteGate.key = key;
    deleteGate.release = new Promise(() => undefined);
    deleteGate.entered = () => {
      entered = true;
    };
    const held = await holdArtifact(id);
    try {
      const foreign = await deleteArtifact(other.cookie, id);
      const member = await deleteArtifact(bea.cookie, id);
      expect(foreign.status).toBe(404);
      expect(member.status).toBe(404);
      expect(entered).toBe(false);
      expect(await claimToken(id)).toBe("hidden");
      await held.release();
      await prisma.$executeRaw`DELETE FROM artifact WHERE id = ${id}::uuid`;
      const after = await deleteArtifact(other.cookie, id);
      expect(after.status).toBe(404);
    } finally {
      deleteGate.key = null;
      deleteGate.entered = null;
      deleteGate.release = null;
      await held.release();
    }
  });

  it("returns storage unavailable when the follow-up read fails", async () => {
    const ada = await owner("read-fail");
    const id = await upload(ada.cookie, "read.html", "<p>read</p>");
    const key = (await prisma.artifact.findUniqueOrThrow({ where: { id } })).objectKey;
    await prisma.$executeRaw`
      UPDATE artifact
      SET deletion_claim = 'read',
          deletion_claimed_at = CURRENT_TIMESTAMP
      WHERE id = ${id}::uuid
    `;
    const repository = app.get(ArtifactsRepository);
    const original = repository.findById.bind(repository);
    let reads = 0;
    repository.findById = async (artifactId: string) => {
      reads += 1;
      if (reads > 1) {
        throw new Error("database read failed");
      }
      return original(artifactId);
    };
    failKeys.add(key);
    try {
      const failed = await deleteArtifact(ada.cookie, id);
      expect(failed.status).toBe(503);
      expect((await failed.json()).error.code).toBe("STORAGE_UNAVAILABLE");
      expect(await claimToken(id)).toBe("read");
      expect(objects.has(key)).toBe(true);
    } finally {
      repository.findById = original;
      failKeys.delete(key);
    }
  });

  function nextEmail(label: string): string {
    sequence += 1;
    return `${label}${sequence}@example.com`;
  }

  async function owner(label: string): Promise<Person> {
    const user = await register({ email: nextEmail(label), password: "password-123", name: "Ada Owner" });
    const organization = await createOrg(user.cookie, `${label} lab`);
    await verify(user.userId);
    const memberId = await membershipId(user.userId, organization.id);
    return { ...user, organizationId: organization.id, memberId };
  }

  async function addMember(org: Person, name: string): Promise<Person> {
    const user = await register({ email: nextEmail("member"), password: "password-123", name });
    await verify(user.userId);
    const memberId = randomUUID();
    await prisma.member.create({
      data: {
        id: memberId,
        organizationId: org.organizationId,
        userId: user.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await prisma.$executeRaw`
      UPDATE session
      SET "activeOrganizationId" = ${org.organizationId}
      WHERE "userId" = ${user.userId}
    `;
    return { ...user, organizationId: org.organizationId, memberId };
  }

  async function membershipId(userId: string, organizationId: string): Promise<string> {
    const row = await prisma.member.findFirstOrThrow({ where: { userId, organizationId } });
    return row.id;
  }

  async function register(input: { email: string; password: string; name: string }): Promise<SignedUp> {
    const response = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-forwarded-for": uniqueIp(),
      },
      body: JSON.stringify(input),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`sign-up failed ${response.status}: ${text}`);
    }
    const parsed = JSON.parse(text) as { user?: { id?: string } };
    const userId = parsed.user?.id;
    if (!userId) {
      throw new Error(`sign-up did not return a user: ${text}`);
    }
    const pairs = response.headers.getSetCookie?.() ?? [];
    const cookie = pairs.map((value) => value.split(";", 1)[0]?.trim()).filter((value): value is string => Boolean(value)).join("; ");
    if (cookie.length === 0) {
      throw new Error("sign-up did not set a session cookie");
    }
    return { userId, email: input.email, name: input.name, cookie };
  }

  async function createOrg(cookie: string, name: string): Promise<{ id: string }> {
    const response = await sendJson("POST", "/onboarding/organization", cookie, { name });
    if (response.status !== 201 && response.status !== 200) {
      throw new Error(`organization failed ${response.status}: ${JSON.stringify(response.body)}`);
    }
    return { id: String(response.body.organization?.id) };
  }

  function uniqueIp(): string {
    sequence += 1;
    return `198.51.${100 + Math.floor(sequence / 200)}.${(sequence % 200) + 1}`;
  }

  async function verify(userId: string): Promise<void> {
    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
  }

  async function claimToken(id: string): Promise<string | null> {
    const rows = await prisma.$queryRaw<Array<{ deletion_claim: string | null }>>`
      SELECT deletion_claim
      FROM artifact
      WHERE id = ${id}::uuid
    `;
    return rows[0]?.deletion_claim ?? null;
  }

  function uploadWithKey(apiKey: string, filename: string, html: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([html], { type: "text/html" }), filename);
    return fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    }).then(async (response) => {
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`upload failed ${response.status}: ${text}`);
      }
      const parsed = JSON.parse(text) as { artifact?: { id?: string } };
      const artifactId = parsed.artifact?.id;
      if (!artifactId) {
        throw new Error(`upload did not return an id: ${text}`);
      }
      return artifactId;
    });
  }

  function deleteArtifact(cookie: string, id: string): Promise<Response> {
    return fetch(`${baseUrl}/api/v1/artifacts/${id}`, {
      method: "DELETE",
      headers: { cookie, origin: "http://localhost:3000", "x-forwarded-for": uniqueIp() },
    });
  }

  function replaceContent(cookie: string, id: string, html: string): Promise<Response> {
    const form = new FormData();
    form.append("file", new Blob([html], { type: "text/html" }), "note.html");
    return fetch(`${baseUrl}/api/v1/artifacts/${id}/content`, {
      method: "PUT",
      headers: { cookie, origin: "http://localhost:3000" },
      body: form,
    });
  }

  async function upload(cookie: string, filename: string, html: string): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([html], { type: "text/html" }), filename);
    const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { cookie, origin: "http://localhost:3000" },
      body: form,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`upload failed ${response.status}: ${text}`);
    }
    const parsed = JSON.parse(text) as { artifact?: { id?: string } };
    const id = parsed.artifact?.id;
    if (!id) {
      throw new Error(`upload did not return an id: ${text}`);
    }
    return id;
  }

  async function remove(cookie: string, memberId: string, body: Record<string, unknown>): Promise<Response> {
    let payload: Record<string, unknown> = body;
    if (typeof body.artifacts === "string" && typeof body.version !== "string") {
      const preview = await getJson(`/organization/members/${memberId}/removal-preview`, cookie);
      const version = preview.response.status === 200 && typeof preview.body.version === "string"
        ? preview.body.version
        : "0".repeat(64);
      payload = { ...body, version };
    }
    return fetch(`${baseUrl}/api/v1/organization/members/${memberId}`, {
      method: "DELETE",
      headers: {
        cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
        "x-forwarded-for": uniqueIp(),
      },
      body: JSON.stringify(payload),
    });
  }

  async function getJson(path: string, cookie: string): Promise<{ response: Response; body: Payload }> {
    const response = await fetch(`${baseUrl}/api/v1${path}`, { headers: { cookie, origin: "http://localhost:3000" } });
    return { response, body: await response.json() };
  }

  async function sendJson(
    method: string,
    path: string,
    cookie: string | undefined,
    body: unknown,
  ): Promise<{ status: number; body: Payload }> {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        origin: "http://localhost:3000",
        "x-forwarded-for": uniqueIp(),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text.length === 0 ? {} : JSON.parse(text) as Payload };
  }

  async function auditCount(organizationId: string): Promise<number> {
    const rows = await prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS count
      FROM member_removal_audit
      WHERE organization_id = ${organizationId}
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async function latestAudit(organizationId: string): Promise<AuditRow> {
    const rows = await prisma.$queryRaw<AuditRow[]>`
      SELECT action, private_artifacts, recipient_member_id, artifact_ids, deleted_artifact_ids
      FROM member_removal_audit
      WHERE organization_id = ${organizationId}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) {
      throw new Error("Expected a removal audit row.");
    }
    return row;
  }

  async function uploadSharedAndLinked(org: Person, creator: Person): Promise<{ id: string; publicPath: string; shareUrl: string }> {
    const id = await upload(creator.cookie, "linked.html", "<p>linked</p>");
    const shared = await sendJson("PATCH", `/artifacts/${id}`, creator.cookie, {
      accessType: "org_shared",
      organizationId: org.organizationId,
    });
    expect(shared.status).toBe(200);
    const link = await sendJson("POST", `/artifacts/${id}/share`, creator.cookie, undefined);
    expect(link.status).toBe(200);
    const shareUrl = String(link.body.share?.shareUrl);
    const token = shareUrl.slice(shareUrl.lastIndexOf("/") + 1);
    const publicPath = `/api/v1/public/artifacts/${id}/${token}`;
    expect((await fetch(`${baseUrl}${publicPath}`)).status).toBe(200);
    return { id, publicPath, shareUrl };
  }

  // A removed member has no organization, so every product route refuses the session.
  async function expectNoMemberAccess(former: Person, id: string): Promise<void> {
    for (const [method, path] of [
      ["GET", `/artifacts/${id}`],
      ["GET", `/artifacts/${id}/content`],
      ["DELETE", `/artifacts/${id}/share`],
    ] as const) {
      const refused = await sendJson(method, path, former.cookie, undefined);
      expect(refused.status, `${method} ${path}`).toBe(403);
      expect(refused.body.error?.code, `${method} ${path}`).toBe("ORGANIZATION_SETUP_REQUIRED");
    }
  }

  // Requests waiting for an organization row, whichever repository wrote the statement.
  async function waitForOrganizationRowWaiters(minimum: number): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND pid <> pg_backend_pid()
          AND query ~* 'SELECT id[[:space:]]+FROM organization[[:space:]]+WHERE'
      `;
      if (Number(rows[0]?.count ?? 0) >= minimum) {
        return;
      }
      await delay(20);
    }
    throw new Error(`Timed out waiting for ${minimum} requests on an organization row.`);
  }

  async function holdOrganization(organizationId: string): Promise<HeldConnection> {
    return hold(`SELECT id FROM organization WHERE id = $1 FOR UPDATE`, [organizationId]);
  }

  async function holdUser(userId: string): Promise<HeldConnection> {
    return hold(`SELECT id FROM "user" WHERE id = $1 FOR UPDATE`, [userId]);
  }

  async function holdArtifact(id: string): Promise<HeldConnection> {
    return hold(`SELECT id FROM artifact WHERE id = $1::uuid FOR UPDATE`, [id]);
  }

  async function hold(sql: string, values: unknown[]): Promise<HeldConnection> {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is not set.");
    }
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await client.query("BEGIN");
    await client.query(sql, values);
    let closed = false;
    const finish = async (statement: "COMMIT" | "ROLLBACK"): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await client.query(statement);
      } catch {
        // The transaction may already be closed.
      }
      try {
        await client.end();
      } catch {
        // The client may already be closed.
      }
    };
    const held = {
      client,
      release: () => finish("ROLLBACK"),
      commit: () => finish("COMMIT"),
    };
    openHolds.push(held);
    return held;
  }

  async function waitForLockQuery(fragment: string, minimum = 1): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND pid <> pg_backend_pid()
          AND query ILIKE ${`%${fragment}%`}
      `;
      if (Number(rows[0]?.count ?? 0) >= minimum) {
        return;
      }
      await delay(20);
    }
    throw new Error(`Timed out waiting for ${minimum} locks on ${fragment}.`);
  }

  function waitForUserLock(minimum = 1): Promise<void> {
    return waitForLockQuery('FROM "user"', minimum);
  }

  function waitForArtifactLock(): Promise<void> {
    return waitForLockQuery("UPDATE artifact");
  }

  async function waitForArtifactRowLock(minimum: number): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND pid <> pg_backend_pid()
          AND query ILIKE '%FOR UPDATE%'
          AND query ILIKE '%artifact%'
      `;
      if (Number(rows[0]?.count ?? 0) >= minimum) {
        return;
      }
      await delay(20);
    }
    const waiting = await prisma.$queryRaw<Array<{ query: string }>>`
      SELECT query
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid()
    `;
    throw new Error(`Timed out waiting for ${minimum} artifact locks. Waiting: ${waiting.map((row) => row.query).join(" || ")}`);
  }

  async function waitForOrganizationLockWaiters(minimum: number): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 3_000) {
      const rows = await prisma.$queryRaw<Array<{ count: number }>>`
        SELECT COUNT(*)::int AS count
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%FOR UPDATE%'
          AND query ILIKE '%organization%'
      `;
      if (Number(rows[0]?.count ?? 0) >= minimum) {
        return;
      }
      await delay(20);
    }
    throw new Error("Timed out waiting for an organization lock.");
  }
});

type SignedUp = { userId: string; email: string; name: string; cookie: string };
type Person = SignedUp & { organizationId: string; memberId: string };
type Payload = {
  member?: { id: string; name: string };
  artifacts?: { total: number; private: number; orgShared: number; withPublicLink: number };
  members?: Array<{ id: string }>;
  invitation?: { id: string };
  organization?: { id: string };
  share?: { shareUrl?: string | null; shared?: boolean };
  items?: Array<{ id: string; name?: string | null }>;
  grant?: { token?: string };
  error?: { code: string };
  version?: string;
};
type HeldConnection = {
  client: Client;
  release: () => Promise<void>;
  commit: () => Promise<void>;
};
type AuditRow = {
  action: string;
  private_artifacts: string | null;
  recipient_member_id: string | null;
  artifact_ids: string[];
  deleted_artifact_ids: string[];
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createApp(): Promise<INestApplication> {
  const store: BlobStore = {
    async put(input) {
      objects.set(input.objectKey, input.body);
    },
    async get(objectKey) {
      const body = objects.get(objectKey);
      if (!body) {
        throw new BlobNotFoundError(objectKey);
      }
      return { body: (async function* stream() { yield body; })() };
    },
    async delete(objectKey) {
      if (ambiguousKeys.has(objectKey)) {
        throw new BlobStoreUnavailableError("Object storage is unavailable");
      }
      deletedKeys.push(objectKey);
      if (storageWatch.ownerUserId && storageWatch.removedUserId && storageWatch.organizationId) {
        const databaseUrl = process.env.DATABASE_URL;
        if (!databaseUrl) {
          throw new Error("DATABASE_URL is not set.");
        }
        const client = new Client({ connectionString: databaseUrl });
        await client.connect();
        try {
          const artifact = await client.query<{ creator_user_id: string; access_type: string }>(
            `SELECT creator_user_id, access_type FROM artifact WHERE object_key = $1`,
            [objectKey],
          );
          const row = artifact.rows[0];
          if (!row || row.creator_user_id !== storageWatch.ownerUserId || row.access_type !== "private") {
            earlyStorage = `Storage delete ran before the removal committed for ${objectKey}.`;
          }
          const member = await client.query(
            `SELECT id FROM member WHERE "userId" = $1 AND "organizationId" = $2`,
            [storageWatch.removedUserId, storageWatch.organizationId],
          );
          if (member.rows.length !== 0) {
            earlyStorage = "Storage delete ran before the membership was removed.";
          }
        } finally {
          await client.end();
        }
      }
      if (deleteGate.key === objectKey && deleteGate.release) {
        deleteGate.entered?.();
        await deleteGate.release;
      }
      if (failKeys.has(objectKey)) {
        throw new BlobStoreUnavailableError("Object storage is unavailable");
      }
      objects.delete(objectKey);
    },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
    .overrideProvider(API_CONFIG)
    .useValue(config)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .overrideProvider(EMAIL_SENDER)
    .useValue(sender)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  return application;
}
