import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ARTIFACT_TYPES } from "@factrove/contracts";
import type { CreateArtifactInput } from "../src/database/types/artifact-record.js";
import { ArtifactsRepository } from "../src/database/repositories/artifacts.repository.js";
import { purgeOrganizationContent } from "../src/organizations/purge.js";
import { PrismaService } from "../src/database/prisma.service.js";
import {
  localOrganizationFixture,
  localUserFixture,
  seedLocalIdentities,
} from "../src/database/seed/seed-local-identities.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
const schemaPath = fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url));
const projectMigrationPath = fileURLToPath(
  new URL("../prisma/migrations/20261227000000_add_projects/migration.sql", import.meta.url),
);
const configPath = fileURLToPath(new URL("../auth-schema.config.ts", import.meta.url));
const testDatabaseName = "factrove_test";

function withDatabase(databaseUrl: string, database: string): string {
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  return url.href;
}

function artifactInput(overrides: Partial<CreateArtifactInput> = {}): CreateArtifactInput {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    creatorUserId: localUserFixture.id,
    organizationId: localOrganizationFixture.id,
    accessType: "private",
    mimeType: "text/html",
    sizeBytes: 12,
    ...overrides,
  };
}

describe("Better Auth schema generation", () => {
  it("regenerates the Prisma schema from the backend auth config without changing it", async () => {
    const config = await readFile(configPath, "utf8");
    expect(config).toContain("prismaAdapter(prisma, {");
    expect(config).toContain('provider: "postgresql"');
    expect(config).toContain("plugins: [organization({ schema: organizationSchema }), factroveApiKey()]");

    const before = await readFile(schemaPath, "utf8");
    const result = await execFileAsync("pnpm", ["db:generate-schema"], { cwd: apiRoot });
    const after = await readFile(schemaPath, "utf8");
    const output = `${result.stdout}\n${result.stderr}`;

    expect(after).toBe(before);
    expect(output).toContain("already up to date");
    expect(output).not.toContain("Prisma schema mismatch");
    expect(after).toContain("model User");
    expect(after).toContain("model Organization");
    expect(after).toContain("model Session");
    expect(after).toContain("model Account");
    expect(after).toContain("model Verification");
    expect(after).toContain("model Member");
    expect(after).toContain("model Invitation");
    expect(after).toContain("model Artifact");
    expect(after).toContain("model Subscription");
    expect(after).toContain("model BillingEvent");
    expect(after).toContain("model BillingNotice");
    expect(after).toContain("model BillingGrantRun");
    expect(after).toMatch(/subscription\s+Subscription\?/);
    expect(after).toMatch(/billingNotices\s+BillingNotice\[\]/);
    expect(after).not.toMatch(/billingEvents/);
    expect(after).not.toMatch(/userId\s+String\s+@unique/);
    expect(after).not.toMatch(/@@unique\(\[userId\]\)/);
  });
});

describe("PostgreSQL artifact persistence", () => {
  let prisma: PrismaService;
  let repository: ArtifactsRepository;
  let secondDeployOutput = "";

  beforeAll(async () => {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
    const baseUrl = process.env.DATABASE_URL;
    if (!baseUrl) {
      throw new Error("DATABASE_URL is required. Point apps/api/.env at the local PostgreSQL server.");
    }

    const admin = new Client({ connectionString: withDatabase(baseUrl, "postgres") });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${testDatabaseName} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${testDatabaseName}`);
    } finally {
      await admin.end();
    }

    const testUrl = withDatabase(baseUrl, testDatabaseName);
    process.env.DATABASE_URL = testUrl;
    const migrateEnv = { ...process.env, DATABASE_URL: testUrl };
    const migrateArgs = ["exec", "prisma", "migrate", "deploy"];
    await execFileAsync("pnpm", migrateArgs, { cwd: apiRoot, env: migrateEnv });
    const second = await execFileAsync("pnpm", migrateArgs, { cwd: apiRoot, env: migrateEnv });
    secondDeployOutput = `${second.stdout}\n${second.stderr}`;

    prisma = new PrismaService();
    await prisma.$connect();
    repository = new ArtifactsRepository(prisma);
    await seedLocalIdentities(prisma);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.artifact.deleteMany();
    await prisma.memberRemovalAudit.deleteMany();
    await prisma.apikey.deleteMany();
    await prisma.member.deleteMany();
    await prisma.invitation.deleteMany();
    await prisma.session.deleteMany();
    await prisma.account.deleteMany();
    await prisma.user.deleteMany({ where: { id: { not: localUserFixture.id } } });
    await prisma.organization.deleteMany({ where: { id: { not: localOrganizationFixture.id } } });
  });

  it("applies the initial migration once and reports no pending changes on the next deploy", async () => {
    expect(secondDeployOutput).toContain("No pending migrations to apply.");
    const applied = await prisma.$queryRaw<{ migration_name: string }[]>`
      SELECT migration_name FROM _prisma_migrations ORDER BY migration_name
    `;
    expect(applied.map((row) => row.migration_name)).toEqual([
      "20261011120000_add_identity_and_artifact",
      "20261018210000_add_apikey",
      "20261020120000_add_artifact_share",
      "20261020143000_pair_artifact_share_columns",
      "20261021090000_add_share_password",
      "20261021170000_add_artifact_object_key",
      "20261021193000_add_artifact_name",
      "20261115190000_backfill_organizations",
      "20261115200000_org_owned_api_keys",
      "20261122120000_delete_plaintext_password_reset_tokens",
      "20261123140000_invitation_tokens_and_api_key_creator",
      "20261129150000_add_artifact_type",
      "20261205120000_check_artifact_mime_type",
      "20261213150000_add_billing_tables",
      "20261213150000_member_removal_audit",
      "20261213170000_artifact_deletion_claim",
      "20261213180000_artifact_deletion_claim_recovery",
      "20261213190000_artifact_deletion_audit_link",
      "20261220050000_add_checkout_intents_and_paused_at",
      "20261222190000_billing_notice_delivered_at",
      "20261223120000_subscription_pending_operation",
      "20261223130000_checkout_transaction_dispatch",
      "20261223130001_checkout_transaction_dispatch_backfill",
      "20261223140000_subscription_pending_dispatch_deadline",
      "20261223150000_checkout_intent_send_deadline",
      "20261223160000_subscription_pending_dispatch_may_have_sent",
      "20261223170000_checkout_transaction_send_refused",
      "20261227000000_add_projects",
      "20261228120000_add_customer_ownership",
      "20261228130000_subscription_pending_recovery_transaction",
      "20270101000000_organization_api_key_max_expires_in",
      "20270102000000_self_host_access",
    ]);
  });

  it("keeps the artifact project foreign key UUID in Prisma and the migration", async () => {
    const schema = await readFile(schemaPath, "utf8");
    expect(schema).toMatch(/projectId\s+String\?\s+@map\("project_id"\)\s+@db\.Uuid/);
    const columns = await prisma.$queryRaw<Array<{ table_name: string; column_name: string; data_type: string }>>`
      SELECT c.relname AS table_name,
             a.attname AS column_name,
             format_type(a.atttypid, a.atttypmod) AS data_type
      FROM pg_catalog.pg_attribute AS a
      JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
      WHERE c.relname IN ('artifact', 'project')
        AND a.attname IN ('project_id', 'id')
        AND NOT a.attisdropped
    `;
    expect(columns.find((row) => row.table_name === "artifact" && row.column_name === "project_id")?.data_type).toBe("uuid");
    expect(columns.find((row) => row.table_name === "project" && row.column_name === "id")?.data_type).toBe("uuid");
  });

  it("matches the Prisma composite project foreign key and clears links before deletion", async () => {
    const generated = await execFileAsync("pnpm", [
      "exec",
      "prisma",
      "migrate",
      "diff",
      "--from-empty",
      "--to-schema-datamodel",
      "prisma/schema.prisma",
      "--script",
    ], { cwd: apiRoot });
    const compositeForeignKey = 'ALTER TABLE "artifact" ADD CONSTRAINT "artifact_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "project"("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;';
    expect(generated.stdout).toContain(compositeForeignKey);
    const migration = await readFile(projectMigrationPath, "utf8");
    expect(migration).toContain(compositeForeignKey);
    expect(migration).toContain("CREATE TRIGGER factrove_clear_project_links");
    expect(migration).not.toContain("ALTER DATABASE");
    const triggers = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT tgname AS name
      FROM pg_trigger
      WHERE tgname = 'factrove_clear_project_links'
        AND NOT tgisinternal
    `;
    expect(triggers.map((row) => row.name)).toEqual(["factrove_clear_project_links"]);
  });

  it("updates artifact project links atomically only while the creator is still a member", async () => {
    const projectId = randomUUID();
    await prisma.project.create({
      data: {
        id: projectId,
        organizationId: localOrganizationFixture.id,
        createdByUserId: localUserFixture.id,
        name: "Membership project",
      },
    });
    try {
      const memberId = randomUUID();
      const sessionId = randomUUID();
      await prisma.member.create({
        data: {
          id: memberId,
          organizationId: localOrganizationFixture.id,
          userId: localUserFixture.id,
          createdAt: new Date(),
        },
      });
      await prisma.session.create({
        data: {
          id: sessionId,
          expiresAt: new Date(Date.now() + 60_000),
          token: `${sessionId}-token`,
          userId: localUserFixture.id,
        },
      });
      const artifact = await repository.create(artifactInput({ projectId }));
      expect(artifact.projectId).toBe(projectId);

      const cleared = await repository.updateProject({
        id: artifact.id,
        creatorUserId: localUserFixture.id,
        organizationId: localOrganizationFixture.id,
        projectId: null,
        membershipId: memberId,
        sessionId,
        apiKeyId: null,
      });
      expect(cleared?.projectId).toBeNull();
      const relinked = await repository.updateProject({
        id: artifact.id,
        creatorUserId: localUserFixture.id,
        organizationId: localOrganizationFixture.id,
        projectId,
        membershipId: memberId,
        sessionId,
        apiKeyId: null,
      });
      expect(relinked?.projectId).toBe(projectId);

      await prisma.member.deleteMany({
        where: { userId: localUserFixture.id, organizationId: localOrganizationFixture.id },
      });
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: localOrganizationFixture.id,
          userId: localUserFixture.id,
          createdAt: new Date(),
        },
      });
      const denied = await repository.updateProject({
        id: artifact.id,
        creatorUserId: localUserFixture.id,
        organizationId: localOrganizationFixture.id,
        projectId: null,
        membershipId: memberId,
        sessionId,
        apiKeyId: null,
      });
      expect(denied).toBeNull();
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).projectId).toBe(projectId);
    } finally {
      await prisma.artifact.deleteMany();
      await prisma.project.delete({ where: { id: projectId } });
      await prisma.member.deleteMany({
        where: { userId: localUserFixture.id, organizationId: localOrganizationFixture.id },
      });
    }
  });

  it("rejects a mime type other than html or markdown", async () => {
    const created = await repository.create(artifactInput());
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "artifact" SET "mime_type" = $1 WHERE "id" = $2::uuid`,
        "text/plain",
        created.id,
      ),
    ).rejects.toThrow(/artifact_mime_type_check|23514/);
  });

  it("references generated user and organization identities and leaves member.userId non-unique", async () => {
    const tables = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
      ORDER BY tablename
    `;
    expect(tables.map((row) => row.tablename)).toEqual([
      "account",
      "apikey",
      "artifact",
      "artifact_deletion_audit",
      "billing_checkout_intent",
      "billing_customer_ownership",
      "billing_event",
      "billing_grant_run",
      "billing_notice",
      "billing_verified_history",
      "google_sign_in",
      "invitation",
      "member",
      "member_removal_audit",
      "organization",
      "organization_join_block",
      "project",
      "session",
      "subscription",
      "user",
      "verification",
    ]);

    const foreignKeys = await prisma.$queryRaw<
      {
        constraint_name: string;
        column_name: string;
        foreign_column_name: string;
        foreign_table: string;
        delete_rule: string;
        update_rule: string;
      }[]
    >`
      SELECT
        c.conname AS constraint_name,
        source.attname AS column_name,
        destination.attname AS foreign_column_name,
        foreign_table.relname AS foreign_table,
        CASE c.confdeltype
          WHEN 'r' THEN 'RESTRICT'
          WHEN 'n' THEN 'SET NULL'
          WHEN 'c' THEN 'CASCADE'
          WHEN 'a' THEN 'NO ACTION'
          ELSE c.confdeltype::text
        END AS delete_rule,
        CASE c.confupdtype
          WHEN 'r' THEN 'RESTRICT'
          WHEN 'n' THEN 'SET NULL'
          WHEN 'c' THEN 'CASCADE'
          WHEN 'a' THEN 'NO ACTION'
          ELSE c.confupdtype::text
        END AS update_rule
      FROM pg_constraint c
      JOIN pg_class foreign_table ON foreign_table.oid = c.confrelid
      JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS source_ref(attnum, ordinality) ON true
      JOIN pg_attribute source
        ON source.attrelid = c.conrelid AND source.attnum = source_ref.attnum
      JOIN LATERAL unnest(c.confkey) WITH ORDINALITY AS destination_ref(attnum, ordinality) ON true
        AND destination_ref.ordinality = source_ref.ordinality
      JOIN pg_attribute destination
        ON destination.attrelid = c.confrelid AND destination.attnum = destination_ref.attnum
      WHERE c.conrelid = 'artifact'::regclass AND c.contype = 'f'
      ORDER BY c.conname, source_ref.ordinality
    `;
    expect(foreignKeys).toEqual([
      {
        constraint_name: "artifact_creator_user_id_fkey",
        column_name: "creator_user_id",
        foreign_column_name: "id",
        foreign_table: "user",
        delete_rule: "RESTRICT",
        update_rule: "CASCADE",
      },
      {
        constraint_name: "artifact_organization_id_fkey",
        column_name: "organization_id",
        foreign_column_name: "id",
        foreign_table: "organization",
        delete_rule: "RESTRICT",
        update_rule: "CASCADE",
      },
      {
        constraint_name: "artifact_organization_id_project_id_fkey",
        column_name: "organization_id",
        foreign_column_name: "organization_id",
        foreign_table: "project",
        delete_rule: "RESTRICT",
        update_rule: "RESTRICT",
      },
      {
        constraint_name: "artifact_organization_id_project_id_fkey",
        column_name: "project_id",
        foreign_column_name: "id",
        foreign_table: "project",
        delete_rule: "RESTRICT",
        update_rule: "RESTRICT",
      },
    ]);

    const memberIndexes = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'member'
    `;
    expect(
      memberIndexes.filter(
        (row) =>
          row.indexdef.includes("UNIQUE") &&
          row.indexdef.includes("userId") &&
          !row.indexdef.includes("organizationId"),
      ),
    ).toEqual([]);

    const artifactIndexes = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'artifact' ORDER BY indexname
    `;
    expect(artifactIndexes.map((row) => row.indexname)).toEqual([
      "artifact_creator_created_id_idx",
      "artifact_org_access_created_id_idx",
      "artifact_pkey",
      "artifact_project_id_idx",
      "artifact_share_token_hash_key",
    ]);

    const projectIndexes = await prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'project' ORDER BY indexname
    `;
    expect(projectIndexes.map((row) => row.indexname)).toEqual([
      "project_organization_id_id_key",
      "project_organization_id_idx",
      "project_organization_repository_pair_idx",
      "project_pkey",
    ]);

    const createdAtType = await prisma.$queryRaw<{ data_type: string }[]>`
      SELECT data_type
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'artifact' AND column_name = 'created_at'
    `;
    expect(createdAtType[0]?.data_type).toBe("timestamp with time zone");
  });

  it("allows one user to belong to multiple organizations", async () => {
    const createdAt = new Date("2026-02-01T00:00:00.000Z");
    await prisma.organization.create({
      data: { id: "other-org", name: "Other Organization", slug: "other", createdAt },
    });
    await prisma.member.create({
      data: {
        id: "member-local",
        organizationId: localOrganizationFixture.id,
        userId: localUserFixture.id,
        createdAt,
      },
    });
    await prisma.member.create({
      data: { id: "member-other", organizationId: "other-org", userId: localUserFixture.id, createdAt },
    });

    const memberships = await prisma.member.findMany({
      where: { userId: localUserFixture.id },
      orderBy: { id: "asc" },
    });
    expect(memberships.map((row) => row.organizationId)).toEqual(["local-org", "other-org"]);
  });

  it("keeps local fixture ids stable when the seed runs twice", async () => {
    await seedLocalIdentities(prisma);
    await seedLocalIdentities(prisma);

    const users = await prisma.user.findMany();
    const organizations = await prisma.organization.findMany();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      id: localUserFixture.id,
      name: localUserFixture.name,
      email: localUserFixture.email,
      emailVerified: localUserFixture.emailVerified,
    });
    expect(organizations).toHaveLength(1);
    expect(organizations[0]).toMatchObject({
      id: localOrganizationFixture.id,
      name: localOrganizationFixture.name,
      slug: localOrganizationFixture.slug,
    });
    expect(organizations[0]?.createdAt.toISOString()).toBe(localOrganizationFixture.createdAt.toISOString());
    expect(await prisma.account.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
  });

  it("filters mine and org artifacts independently", async () => {
    await prisma.user.create({
      data: {
        id: "other-user",
        name: "Other User",
        email: "other@example.invalid",
        emailVerified: false,
      },
    });
    const minePrivate = await repository.create(artifactInput({ accessType: "private" }));
    const mineShared = await repository.create(artifactInput({ accessType: "org_shared" }));
    const otherPrivate = await repository.create(
      artifactInput({ creatorUserId: "other-user", accessType: "private" }),
    );
    const otherShared = await repository.create(
      artifactInput({ creatorUserId: "other-user", accessType: "org_shared" }),
    );

    const mine = await repository.list({
      view: "mine",
      userId: localUserFixture.id,
      organizationId: localOrganizationFixture.id,
    });
    const org = await repository.list({
      view: "org",
      userId: localUserFixture.id,
      organizationId: localOrganizationFixture.id,
    });
    const otherMine = await repository.list({
      view: "mine",
      userId: "other-user",
      organizationId: localOrganizationFixture.id,
    });
    const noOrganization = await repository.list({
      view: "org",
      userId: localUserFixture.id,
      organizationId: null,
    });

    expect(mine.map((row) => row.id).sort()).toEqual([minePrivate.id, mineShared.id].sort());
    expect(org.map((row) => row.id).sort()).toEqual([mineShared.id, otherShared.id].sort());
    expect(otherMine.map((row) => row.id).sort()).toEqual([otherPrivate.id, otherShared.id].sort());
    expect(noOrganization).toEqual([]);
    expect(org.some((row) => row.id === otherPrivate.id)).toBe(false);
    expect((await repository.findById(mineShared.id))?.id).toBe(mineShared.id);
    expect(await repository.findById(randomUUID())).toBeNull();
  });

  it("orders artifacts by created_at descending and then id descending", async () => {
    const olderId = "00000000-0000-4000-8000-000000000002";
    const newerId = "00000000-0000-4000-8000-000000000001";
    const tieLow = "00000000-0000-4000-8000-000000000010";
    const tieHigh = "00000000-0000-4000-8000-000000000020";
    for (const id of [olderId, newerId, tieLow, tieHigh]) {
      await repository.create(artifactInput({ id }));
    }
    await prisma.artifact.update({
      where: { id: olderId },
      data: { createdAt: new Date("2026-10-01T00:00:00.000Z") },
    });
    await prisma.artifact.update({
      where: { id: newerId },
      data: { createdAt: new Date("2026-10-02T00:00:00.000Z") },
    });
    const sameTime = new Date("2026-09-01T00:00:00.000Z");
    await prisma.artifact.update({ where: { id: tieLow }, data: { createdAt: sameTime } });
    await prisma.artifact.update({ where: { id: tieHigh }, data: { createdAt: sameTime } });

    const listed = await repository.list({
      view: "mine",
      userId: localUserFixture.id,
      organizationId: localOrganizationFixture.id,
    });
    expect(listed.map((row) => row.id)).toEqual([newerId, olderId, tieHigh, tieLow]);
    expect(listed[0]?.createdAt.toISOString()).toBe("2026-10-02T00:00:00.000Z");
  });

  it("updates and deletes an artifact without changing created_at", async () => {
    const created = await repository.create(artifactInput());
    const uploadedAt = new Date("2026-10-11T15:04:05.000Z");
    const updated = await repository.update(created.id, { sizeBytes: 40, uploadedAt, accessType: "org_shared" });

    expect(updated.createdAt.toISOString()).toBe(created.createdAt.toISOString());
    expect(updated.sizeBytes).toBe(40);
    expect(updated.accessType).toBe("org_shared");
    expect(updated.uploadedAt?.toISOString()).toBe("2026-10-11T15:04:05.000Z");
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.createdAt.toISOString()).toBe(created.createdAt.toISOString());

    const deleted = await repository.delete(created.id);
    expect(deleted.id).toBe(created.id);
    expect(deleted.objectKey).toBe(`${created.id}.html`);
    expect(deleted.contentRevision).toBe(0);
    expect(await repository.findById(created.id)).toBeNull();
    await expect(repository.update(created.id, { sizeBytes: 1 })).rejects.toMatchObject({ code: "P2025" });
    await expect(repository.delete(created.id)).rejects.toMatchObject({ code: "P2025" });
  });

  it("renames an artifact without changing content or created_at", async () => {
    const created = await repository.create(artifactInput({ name: "Original" }));
    const renamed = await repository.rename(created.id, "Renamed");
    expect(renamed?.name).toBe("Renamed");
    expect(renamed?.objectKey).toBe(created.objectKey);
    expect(renamed?.contentRevision).toBe(created.contentRevision);
    expect(renamed?.accessType).toBe(created.accessType);
    expect(renamed?.createdAt.toISOString()).toBe(created.createdAt.toISOString());
    expect(renamed && renamed.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
    expect(await repository.rename(randomUUID(), "Missing")).toBeNull();
  });

  it("stores a nullable name and changes it only in the revision update that sets it", async () => {
    const column = await prisma.$queryRaw<{ data_type: string; character_maximum_length: number; is_nullable: string }[]>`
      SELECT data_type, character_maximum_length, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'artifact' AND column_name = 'name'
    `;
    expect(column).toHaveLength(1);
    expect(column[0]?.data_type).toBe("character varying");
    expect(Number(column[0]?.character_maximum_length)).toBe(120);
    expect(column[0]?.is_nullable).toBe("YES");

    const emoji = "👍".repeat(120);
    const wide = await repository.create(artifactInput({ name: emoji }));
    expect(wide.name).toBe(emoji);
    const storedLength = await prisma.$queryRaw<{ length: number }[]>`
      SELECT char_length("name")::int AS length FROM "artifact" WHERE "id" = ${wide.id}::uuid
    `;
    expect(Number(storedLength[0]?.length)).toBe(120);
    await expect(
      prisma.$executeRaw`UPDATE "artifact" SET "name" = ${"👍".repeat(121)} WHERE "id" = ${wide.id}::uuid`,
    ).rejects.toThrow(/value too long|22001/);

    const unnamed = await repository.create(artifactInput());
    expect(unnamed.name).toBeNull();
    const named = await repository.create(artifactInput({ name: "X launch calendar" }));
    expect(named.name).toBe("X launch calendar");

    const uploadedAt = new Date("2026-10-21T12:00:00.000Z");
    const kept = await repository.commitContent({
      id: named.id,
      expectedRevision: named.contentRevision,
      objectKey: `${named.id}/${randomUUID()}.html`,
      sizeBytes: 20,
      uploadedAt,
    });
    expect(kept).toBe(true);
    expect((await repository.findById(named.id))?.name).toBe("X launch calendar");

    const current = await repository.findById(named.id);
    const renamedKey = `${named.id}/${randomUUID()}.html`;
    const renamed = await repository.commitContent({
      id: named.id,
      expectedRevision: current?.contentRevision ?? -1,
      objectKey: renamedKey,
      sizeBytes: 21,
      uploadedAt,
      name: "Renamed calendar",
    });
    expect(renamed).toBe(true);
    const stale = await repository.commitContent({
      id: named.id,
      expectedRevision: current?.contentRevision ?? -1,
      objectKey: `${named.id}/${randomUUID()}.html`,
      sizeBytes: 22,
      uploadedAt,
      name: "Lost the race",
    });
    expect(stale).toBe(false);
    const stored = await repository.findById(named.id);
    expect(stored?.name).toBe("Renamed calendar");
    expect(stored?.objectKey).toBe(renamedKey);
    expect((await repository.findById(named.id))?.name).toBe("Renamed calendar");
    const shared = await repository.saveShare(named.id, "share-token-value", "c".repeat(64));
    expect((await repository.findShared(named.id, "c".repeat(64)))?.name).toBe("Renamed calendar");
    expect(shared?.name).toBe("Renamed calendar");
  });

  it("commits a new object key only while the revision still matches", async () => {
    const created = await repository.create(artifactInput());
    expect(created.objectKey).toBe(`${created.id}.html`);
    expect(created.contentRevision).toBe(0);
    const uploadedAt = new Date("2026-10-21T12:00:00.000Z");
    const nextKey = `${created.id}/${randomUUID()}.html`;
    const committed = await repository.commitContent({
      id: created.id,
      expectedRevision: created.contentRevision,
      objectKey: nextKey,
      sizeBytes: 40,
      uploadedAt,
    });
    expect(committed).toBe(true);
    const staleKey = `${created.id}/${randomUUID()}.html`;
    const stale = await repository.commitContent({
      id: created.id,
      expectedRevision: created.contentRevision,
      objectKey: staleKey,
      sizeBytes: 80,
      uploadedAt: new Date("2026-10-21T13:00:00.000Z"),
    });
    expect(stale).toBe(false);
    const missing = await repository.commitContent({
      id: randomUUID(),
      expectedRevision: 0,
      objectKey: nextKey,
      sizeBytes: 1,
      uploadedAt,
    });
    expect(missing).toBe(false);

    const stored = await repository.findById(created.id);
    expect(stored?.objectKey).toBe(nextKey);
    expect(stored?.sizeBytes).toBe(40);
    expect(stored?.contentRevision).toBe(1);
    expect(stored?.uploadedAt?.toISOString()).toBe(uploadedAt.toISOString());
    expect(stored?.createdAt.toISOString()).toBe(created.createdAt.toISOString());
    expect(stored?.accessType).toBe(created.accessType);
    expect(stored?.shareToken).toBeNull();
    await expect(
      prisma.$executeRawUnsafe(`UPDATE "artifact" SET "object_key" = '   ' WHERE "id" = $1::uuid`, created.id),
    ).rejects.toThrow(/artifact_object_key_not_blank|23514/);
  });

  it("stores a share token for the owner and looks public links up by hash", async () => {
    const created = await repository.create(artifactInput());
    expect(created.shareToken).toBeNull();
    expect(created.shareTokenHash).toBeNull();
    const token = "share-token-value";
    const hash = "a".repeat(64);
    const saved = await repository.saveShare(created.id, token, hash);
    expect(saved?.shareToken).toBe(token);
    expect(saved?.shareTokenHash).toBe(hash);
    expect(saved?.sharePasswordHash).toBeNull();
    const raced = await repository.saveShare(created.id, "other-token", "b".repeat(64));
    expect(raced).toBeNull();
    expect((await repository.findById(created.id))?.shareToken).toBe(token);

    const shared = await repository.findShared(created.id, hash);
    expect(shared?.id).toBe(created.id);
    expect(shared?.shareToken).toBe(token);
    expect(shared?.shareTokenHash).toBe(hash);
    expect(await repository.findShared(created.id, "b".repeat(64))).toBeNull();
    expect(await repository.findShared(randomUUID(), hash)).toBeNull();

    expect(shared?.sharePasswordHash).toBeNull();
    const protectedShare = await repository.setSharePassword(created.id, hash, "$argon2id$stored");
    expect(protectedShare?.sharePasswordHash).toBe("$argon2id$stored");
    expect((await repository.findShared(created.id, hash))?.sharePasswordHash).toBe("$argon2id$stored");
    expect(await repository.setSharePassword(created.id, "b".repeat(64), "$argon2id$other")).toBeNull();
    expect((await repository.findById(created.id))?.sharePasswordHash).toBe("$argon2id$stored");
    const unprotected = await repository.clearSharePassword(created.id, hash);
    expect(unprotected?.sharePasswordHash).toBeNull();
    await repository.setSharePassword(created.id, hash, "$argon2id$again");

    const cleared = await repository.clearShare(created.id);
    expect(cleared.shareToken).toBeNull();
    expect(cleared.shareTokenHash).toBeNull();
    expect(cleared.sharePasswordHash).toBeNull();
    expect(await repository.findShared(created.id, hash)).toBeNull();
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "artifact" SET "share_password_hash" = $1 WHERE "id" = $2::uuid`,
        "$argon2id$orphan",
        created.id,
      ),
    ).rejects.toThrow(/artifact_share_password_requires_share_check|23514/);

    const atomic = await repository.create(artifactInput());
    const atomicHash = "c".repeat(64);
    const withPassword = await repository.saveShare(atomic.id, "atomic-token", atomicHash, "$argon2id$atomic");
    expect(withPassword?.shareToken).toBe("atomic-token");
    expect(withPassword?.shareTokenHash).toBe(atomicHash);
    expect(withPassword?.sharePasswordHash).toBe("$argon2id$atomic");

    const paired = await repository.create(artifactInput());
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "artifact" SET "share_token" = $1 WHERE "id" = $2::uuid`,
        "only-the-token",
        paired.id,
      ),
    ).rejects.toThrow(/artifact_share_columns_paired_check|23514/);
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "artifact" SET "share_token_hash" = $1 WHERE "id" = $2::uuid`,
        "c".repeat(64),
        paired.id,
      ),
    ).rejects.toThrow(/artifact_share_columns_paired_check|23514/);
  });

  it("backfills artifact type to general and defaults new rows", async () => {
    const created = await repository.create(artifactInput());
    expect(created.type).toBe("general");

    const migrationPath = fileURLToPath(
      new URL("../prisma/migrations/20261129150000_add_artifact_type/migration.sql", import.meta.url),
    );
    const migrationSql = await readFile(migrationPath, "utf8");
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const preexisting = randomUUID();
    try {
      await client.query(`ALTER TABLE "artifact" DROP COLUMN "type"`);
      await client.query(`DROP TYPE "artifact_type"`);
      await client.query(
        `INSERT INTO "artifact" ("id", "creator_user_id", "organization_id", "access_type", "mime_type", "size_bytes", "object_key", "updated_at")
         VALUES ($1::uuid, $2, $3, 'private', 'text/html', 4, $1::text || '.html', NOW())`,
        [preexisting, localUserFixture.id, localOrganizationFixture.id],
      );
      await client.query(migrationSql);

      const backfilled = await client.query<{ type: string }>(
        `SELECT "type"::text AS type FROM "artifact" WHERE id = $1::uuid`,
        [preexisting],
      );
      expect(backfilled.rows[0]?.type).toBe("general");

      const column = await client.query<{ is_nullable: string; column_default: string | null }>(
        `SELECT is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'artifact' AND column_name = 'type'`,
      );
      expect(column.rows[0]?.is_nullable).toBe("NO");
      expect(column.rows[0]?.column_default).toContain("general");

      const labels = await client.query<{ enumlabel: string }>(
        `SELECT e.enumlabel
         FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'artifact_type'
         ORDER BY e.enumsortorder`,
      );
      expect(labels.rows.map((row) => row.enumlabel)).toEqual([...ARTIFACT_TYPES]);

      const omitted = randomUUID();
      await client.query(
        `INSERT INTO "artifact" ("id", "creator_user_id", "organization_id", "access_type", "mime_type", "size_bytes", "object_key", "updated_at")
         VALUES ($1::uuid, $2, $3, 'private', 'text/html', 4, $1::text || '.html', NOW())`,
        [omitted, localUserFixture.id, localOrganizationFixture.id],
      );
      const omittedRow = await client.query<{ type: string }>(
        `SELECT "type"::text AS type FROM "artifact" WHERE id = $1::uuid`,
        [omitted],
      );
      expect(omittedRow.rows[0]?.type).toBe("general");

      const unknown = randomUUID();
      await expect(
        client.query(
          `INSERT INTO "artifact" ("id", "creator_user_id", "organization_id", "access_type", "type", "mime_type", "size_bytes", "object_key", "updated_at")
           VALUES ($1::uuid, $2, $3, 'private', 'memo', 'text/html', 4, $1::text || '.html', NOW())`,
          [unknown, localUserFixture.id, localOrganizationFixture.id],
        ),
      ).rejects.toThrow(/invalid input value for enum/);
    } finally {
      const column = await client.query<{ is_nullable: string }>(
        `SELECT is_nullable
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'artifact' AND column_name = 'type'`,
      );
      if (column.rows[0]?.is_nullable !== "NO") {
        await client.query(`ALTER TABLE "artifact" DROP COLUMN IF EXISTS "type"`);
        await client.query(`DROP TYPE IF EXISTS "artifact_type"`);
        await client.query(migrationSql);
      }
      await client.end();
    }
  });

  it("rejects missing creators, a null organization, and unknown access values", async () => {
    await expect(repository.create(artifactInput({ creatorUserId: "missing-user" }))).rejects.toMatchObject({
      code: "P2003",
    });
    const missingOrganization = randomUUID();
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "artifact" ("id", "creator_user_id", "organization_id", "access_type", "mime_type", "size_bytes", "object_key", "updated_at")
         VALUES ($1::uuid, $2, NULL, 'private', 'text/html', 1, $1::text || '.html', NOW())`,
        missingOrganization,
        localUserFixture.id,
      ),
    ).rejects.toThrow(/null value|23502/);
    await expect(repository.create(artifactInput({ sizeBytes: -1 }))).rejects.toThrow(
      /artifact_size_bytes_nonnegative_check|23514/,
    );

    const id = randomUUID();
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "artifact" ("id", "creator_user_id", "organization_id", "access_type", "mime_type", "size_bytes", "object_key", "updated_at")
         VALUES ($1::uuid, $2, $3, 'public', 'text/html', 1, $1::text || '.html', NOW())`,
        id,
        localUserFixture.id,
        localOrganizationFixture.id,
      ),
    ).rejects.toThrow(/invalid input value for enum/);
  });

  it("leaves the access tables empty on a fresh database", async () => {
    expect(await prisma.subscription.count()).toBe(0);
    expect(await prisma.billingEvent.count()).toBe(0);
    expect(await prisma.billingNotice.count()).toBe(0);
    expect(await prisma.billingGrantRun.count()).toBe(0);
  });

  it("claims every row of the organization and deletes the object before the row", async () => {
    const first = await repository.create(artifactInput());
    const second = await repository.create(artifactInput());
    const order: string[] = [];
    const deps = {
      claimOrganizationArtifacts: (organizationId: string) =>
        repository.claimOrganizationForPurge(organizationId, randomUUID()),
      completeDeletion: async (id: string) => {
        const claim = await repository.readDeletionClaim(id);
        if (!claim) {
          return "missing";
        }
        order.push("object:" + id);
        const removed = await repository.finishDeletion({
          id,
          token: claim.token,
          contentRevision: claim.contentRevision,
          objectKey: claim.objectKey,
          caller: null,
        });
        order.push("row:" + id);
        return removed ? "deleted" : "conflict";
      },
    };

    const result = await purgeOrganizationContent(deps, first.organizationId);

    expect([...result.deletedArtifactIds].sort()).toEqual([first.id, second.id].sort());
    expect(result.keptArtifactIds).toEqual([]);
    expect(await repository.findById(first.id)).toBeNull();
    expect(await repository.findById(second.id)).toBeNull();
    for (const id of [first.id, second.id]) {
      expect(order.indexOf("object:" + id)).toBeLessThan(order.indexOf("row:" + id));
    }
  });

  it("does not claim or delete an artifact that left the organization before the purge", async () => {
    const created = await repository.create(artifactInput());
    const calls: string[] = [];
    await prisma.organization.create({
      data: { id: "purge-other-org", name: "Purge Other", slug: "purge-other", createdAt: new Date() },
    });
    await prisma.artifact.update({
      where: { id: created.id },
      data: { organizationId: "purge-other-org" },
    });

    const result = await purgeOrganizationContent({
      claimOrganizationArtifacts: (organizationId: string) =>
        repository.claimOrganizationForPurge(organizationId, randomUUID()),
      completeDeletion: async (id: string) => {
        calls.push(id);
        return "missing";
      },
    }, created.organizationId);

    expect(result).toEqual({ deletedArtifactIds: [], keptArtifactIds: [] });
    expect(calls).toEqual([]);
    const remaining = await repository.findById(created.id);
    expect(remaining?.organizationId).toBe("purge-other-org");
    expect(remaining?.deletionClaim).toBeNull();
  });

  it("keeps a claimed row when the storage delete fails and a later purge finishes it, and a claimed row stays in its organization", async () => {
    const created = await repository.create(artifactInput());

    const first = await purgeOrganizationContent({
      claimOrganizationArtifacts: (organizationId: string) =>
        repository.claimOrganizationForPurge(organizationId, randomUUID()),
      completeDeletion: async () => "failed",
    }, created.organizationId);

    expect(first.keptArtifactIds).toEqual([created.id]);
    const kept = await repository.findById(created.id);
    expect(kept).not.toBeNull();
    expect(kept?.deletionClaim).not.toBeNull();
    expect(kept?.accessType).toBe("private");

    const deps = {
      claimOrganizationArtifacts: (organizationId: string) =>
        repository.claimOrganizationForPurge(organizationId, randomUUID()),
      completeDeletion: async (id: string) => {
        const claim = await repository.readDeletionClaim(id);
        if (!claim) {
          return "missing";
        }
        const removed = await repository.finishDeletion({
          id,
          token: claim.token,
          contentRevision: claim.contentRevision,
          objectKey: claim.objectKey,
          caller: null,
        });
        return removed ? "deleted" : "conflict";
      },
    };
    const second = await purgeOrganizationContent(deps, created.organizationId);

    expect(second.deletedArtifactIds).toEqual([created.id]);
    expect(await repository.findById(created.id)).toBeNull();
  });
});

describe("billing tables on an existing database", () => {
  const databaseName = "factrove_test_billing_existing";

  it("adds empty access tables and keeps existing rows", async () => {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
    const baseUrl = process.env.DATABASE_URL;
    if (!baseUrl) {
      throw new Error("DATABASE_URL is required. Point apps/api/.env at the local PostgreSQL server.");
    }

    const admin = new Client({ connectionString: withDatabase(baseUrl, "postgres") });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${databaseName}`);
    } finally {
      await admin.end();
    }

    const client = new Client({ connectionString: withDatabase(baseUrl, databaseName) });
    await client.connect();
    try {
      const migrationsRoot = fileURLToPath(new URL("../prisma/migrations", import.meta.url));
      const names = (await readdir(migrationsRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      const billingMigration = "20261213150000_add_billing_tables";
      const checkoutMigration = "20261220050000_add_checkout_intents_and_paused_at";
      const dispatchMigration = "20261223130000_checkout_transaction_dispatch";
      const customerOwnershipMigration = "20261228120000_add_customer_ownership";
      const billingIndex = names.indexOf(billingMigration);
      const checkoutIndex = names.indexOf(checkoutMigration);
      const dispatchIndex = names.indexOf(dispatchMigration);
      const customerOwnershipIndex = names.indexOf(customerOwnershipMigration);
      expect(billingIndex).toBeGreaterThanOrEqual(0);
      expect(checkoutIndex).toBeGreaterThan(billingIndex);
      expect(dispatchIndex).toBeGreaterThan(checkoutIndex);
      expect(customerOwnershipIndex).toBeGreaterThan(dispatchIndex);

      const applyMigration = async (name: string) => {
        const sql = await readFile(fileURLToPath(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url)), "utf8");
        await client.query(sql);
      };
      for (const name of names.slice(0, billingIndex)) {
        await applyMigration(name);
      }

      await client.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES ('billing-existing-user', 'Existing', 'billing-existing@example.com', true, NOW(), NOW())`,
      );
      await client.query(
        `INSERT INTO "organization" ("id", "name", "slug", "createdAt")
         VALUES ('billing-existing-org', 'Existing', 'billing-existing', NOW())`,
      );
      await client.query(
        `INSERT INTO "artifact" (
           "id", "creator_user_id", "organization_id", "access_type", "type", "mime_type",
           "size_bytes", "object_key", "content_revision", "created_at", "updated_at"
         )
         VALUES (
           '00000000-0000-4000-8000-000000000099', 'billing-existing-user', 'billing-existing-org',
           'private', 'tech_spec', 'text/markdown', 12, '00000000-0000-4000-8000-000000000099/content.md',
           2, NOW(), NOW()
         )`,
      );

      for (const name of names.slice(billingIndex, dispatchIndex)) {
        await applyMigration(name);
      }

      const artifact = await client.query<{ object_key: string; mime_type: string; type: string }>(
        `SELECT "object_key", "mime_type", "type"::text AS type FROM "artifact" WHERE "id" = '00000000-0000-4000-8000-000000000099'`,
      );
      expect(artifact.rows).toEqual([
        {
          object_key: "00000000-0000-4000-8000-000000000099/content.md",
          mime_type: "text/markdown",
          type: "tech_spec",
        },
      ]);
      for (const table of [
        "subscription",
        "billing_checkout_intent",
        "billing_event",
        "billing_notice",
        "billing_grant_run",
      ]) {
        const count = await client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM "${table}"`);
        expect(count.rows[0]?.count).toBe("0");
      }
      const statuses = await client.query<{ enumlabel: string }>(
        `SELECT e.enumlabel FROM pg_enum e
         JOIN pg_type t ON t.oid = e.enumtypid
         WHERE t.typname = 'subscription_status'
         ORDER BY e.enumsortorder`,
      );
      expect(statuses.rows.map((row) => row.enumlabel)).toEqual(["trialing", "active", "past_due", "paused", "canceled"]);
      const pausedAt = await client.query<{ data_type: string }>(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'subscription' AND column_name = 'paused_at'`,
      );
      expect(pausedAt.rows).toEqual([{ data_type: "timestamp with time zone" }]);

      await client.query(
        `INSERT INTO "billing_checkout_intent" (
           "id", "organization_id", "provider", "provider_transaction_id",
           "provider_customer_id", "provider_subscription_id", "plan", "interval",
           "extra_seats", "expected_items", "status", "created_at", "updated_at"
         ) VALUES
           ('legacy-invoice-mapping', 'billing-existing-org', 'paddle', 'txn_legacy_invoice',
            'ctm_existing', NULL, 'standard', 'month', 0, NULL, 'completed', NOW(), NOW()),
           ('genuine-completed-purchase', 'billing-existing-org', 'paddle', 'txn_genuine_purchase',
            'ctm_existing', 'sub_genuine', 'standard', 'month', 0,
            '[{"priceId":"pri_01hvstandard_month_base","quantity":1}]'::jsonb, 'completed', NOW(), NOW()),
           ('genuine-recovered-purchase', 'billing-existing-org', 'paddle', 'txn_recovered_purchase',
            'ctm_existing', NULL, 'standard', 'month', 0,
            '[{"priceId":"pri_01hvstandard_month_base","quantity":1}]'::jsonb, 'completed', NOW(), NOW()),
           ('genuine-detached-purchase', 'billing-existing-org', 'paddle', 'txn_genuine_detached_purchase',
            'ctm_existing', NULL, 'standard', 'month', 0, NULL, 'completed', NOW(), NOW()),
           ('pre-dispatch-creating', 'billing-existing-org', 'paddle', 'txn_pre_dispatch',
            'ctm_existing', NULL, 'standard', 'month', 0, NULL, 'creating', NOW(), NOW())`,
      );
      // Simulate an existing database that has already applied the shipped dispatch migration.
      await applyMigration(dispatchMigration);
      const shippedDispatchRows = await client.query<{
        provider_transaction_id: string;
        transaction_dispatched: boolean;
      }>(
        `SELECT "provider_transaction_id", "transaction_dispatched"
         FROM "billing_checkout_intent"
         ORDER BY "id"`,
      );
      expect(shippedDispatchRows.rows).toEqual([
        { provider_transaction_id: "txn_genuine_purchase", transaction_dispatched: false },
        { provider_transaction_id: "txn_genuine_detached_purchase", transaction_dispatched: false },
        { provider_transaction_id: "txn_recovered_purchase", transaction_dispatched: false },
        { provider_transaction_id: "txn_legacy_invoice", transaction_dispatched: false },
        { provider_transaction_id: "txn_pre_dispatch", transaction_dispatched: true },
      ]);
      await client.query(
        `INSERT INTO "billing_checkout_intent" (
           "id", "organization_id", "provider", "provider_transaction_id",
           "provider_customer_id", "provider_subscription_id", "plan", "interval",
           "extra_seats", "expected_items", "status", "created_at", "updated_at"
         ) VALUES
           ('post-dispatch-creating', 'billing-existing-org', 'paddle', 'txn_post_dispatch',
            'ctm_existing', NULL, 'standard', 'month', 0, NULL, 'creating', NOW(), NOW())`,
      );
      await client.query(
        `UPDATE "billing_checkout_intent"
         SET "provider_subscription_id" = NULL, "transaction_dispatched" = true, "updated_at" = NOW()
         WHERE "provider" = 'paddle' AND "provider_subscription_id" = 'sub_genuine'
           AND "id" <> 'legacy-invoice-mapping' AND "status" = 'completed'
           AND "organization_id" = 'billing-existing-org'`,
      );
      for (const name of names.slice(dispatchIndex + 1, customerOwnershipIndex)) {
        await applyMigration(name);
      }
      const backfilledDispatchRows = await client.query<{
        provider_transaction_id: string;
        transaction_dispatched: boolean;
      }>(
        `SELECT "provider_transaction_id", "transaction_dispatched"
         FROM "billing_checkout_intent"
         ORDER BY "id"`,
      );
      expect(backfilledDispatchRows.rows).toEqual([
        { provider_transaction_id: "txn_genuine_purchase", transaction_dispatched: true },
        { provider_transaction_id: "txn_genuine_detached_purchase", transaction_dispatched: false },
        { provider_transaction_id: "txn_recovered_purchase", transaction_dispatched: true },
        { provider_transaction_id: "txn_legacy_invoice", transaction_dispatched: false },
        { provider_transaction_id: "txn_post_dispatch", transaction_dispatched: false },
        { provider_transaction_id: "txn_pre_dispatch", transaction_dispatched: true },
      ]);
      const pendingColumns = await client.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'subscription'
           AND column_name IN (
             'pending_operation_id',
             'pending_settled_at',
             'pending_dispatch_deadline_at',
             'pending_dispatch_may_have_sent'
           )
         ORDER BY column_name`,
      );
      expect(pendingColumns.rows).toEqual([
        { column_name: "pending_dispatch_deadline_at", data_type: "timestamp with time zone" },
        { column_name: "pending_dispatch_may_have_sent", data_type: "boolean" },
        { column_name: "pending_operation_id", data_type: "text" },
        { column_name: "pending_settled_at", data_type: "timestamp with time zone" },
      ]);
      const checkoutDispatchColumns = await client.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'billing_checkout_intent'
           AND column_name IN ('transaction_dispatched', 'transaction_send_refused', 'send_deadline_at')
         ORDER BY column_name`,
      );
      expect(checkoutDispatchColumns.rows).toEqual([
        { column_name: "send_deadline_at", data_type: "timestamp with time zone" },
        { column_name: "transaction_dispatched", data_type: "boolean" },
        { column_name: "transaction_send_refused", data_type: "boolean" },
      ]);
      for (const name of names.slice(customerOwnershipIndex)) {
        await applyMigration(name);
      }
      const ownershipRows = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "billing_customer_ownership"`,
      );
      expect(ownershipRows.rows[0]?.count).toBe("0");
      const purchaseIntents = await client.query<{
        provider_transaction_id: string;
        provider_subscription_id: string | null;
        transaction_dispatched: boolean;
      }>(
        `SELECT "provider_transaction_id", "provider_subscription_id", "transaction_dispatched"
         FROM "billing_checkout_intent"
         ORDER BY "id"`,
      );
      expect(purchaseIntents.rows).toEqual([
        {
          provider_transaction_id: "txn_genuine_purchase",
          provider_subscription_id: null,
          transaction_dispatched: true,
        },
        {
          provider_transaction_id: "txn_genuine_detached_purchase",
          provider_subscription_id: null,
          transaction_dispatched: false,
        },
        {
          provider_transaction_id: "txn_recovered_purchase",
          provider_subscription_id: null,
          transaction_dispatched: true,
        },
        {
          provider_transaction_id: "txn_legacy_invoice",
          provider_subscription_id: null,
          transaction_dispatched: false,
        },
        {
          provider_transaction_id: "txn_post_dispatch",
          provider_subscription_id: null,
          transaction_dispatched: false,
        },
        {
          provider_transaction_id: "txn_pre_dispatch",
          provider_subscription_id: null,
          transaction_dispatched: true,
        },
      ]);
      const verifiedHistory = await client.query<{
        provider_transaction_id: string;
        provider_subscription_id: string | null;
      }>(
        `SELECT "provider_transaction_id", "provider_subscription_id"
         FROM "billing_verified_history"
         WHERE "provider_transaction_id" = 'txn_legacy_invoice'`,
      );
      expect(verifiedHistory.rows).toEqual([]);
    } finally {
      await client.end();
      const cleanup = new Client({ connectionString: withDatabase(baseUrl, "postgres") });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    }
  });
});
