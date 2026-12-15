// runs daily under a database advisory lock so only one instance works;
// sends due notices to every owner, purges expired organizations
// (dry run unless BILLING_PURGE_LIVE=true), deletes old processed event
// rows; logs ids and counts only, never email addresses or payloads.

import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { EMAIL_SENDER, type EmailSender } from "@factrove/api/dist/mail/email-sender.js";
import { BillingAlerts } from "./alerts.js";
import { CLOCK, type Clock } from "./clock.js";
import { LIFECYCLE_CONFIG, type LifecycleConfig } from "./lifecycle-config.js";
import { buildNotice, latestDueNotice, scheduledNotices } from "./notices.js";
import { addDays, resolveState } from "./plan-entitlements.js";
import { DELETE_AFTER_DAYS } from "./plans.js";
import { ORG_PURGE, type OrgPurge } from "./purge-port.js";

export const LIFECYCLE_LOCK_KEY = 4_217_001;
export const EVENT_RETENTION_DAYS = 90;
export const ORGANIZATION_PAGE_SIZE = 100;

export type LifecycleSummary = {
  ran: boolean;
  noticesSent: number;
  noticeFailures: number;
  purgeCandidates: number;
  purged: number;
  artifactsDeleted: number;
  artifactsKept: number;
  eventsDeleted: number;
};

export const ORGANIZATION_SELECT = {
  id: true,
  name: true,
  createdAt: true,
  subscription: {
    select: {
      plan: true,
      status: true,
      extraSeats: true,
      currentPeriodEnd: true,
      provider: true,
      providerUpdatedAt: true,
      deletesAt: true,
    },
  },
} satisfies Prisma.OrganizationSelect;

type OrganizationRow = Prisma.OrganizationGetPayload<{ select: typeof ORGANIZATION_SELECT }>;

@Injectable()
export class LifecycleJob {
  private readonly logger = new Logger("LifecycleJob");

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(BillingAlerts) private readonly alerts: BillingAlerts,
    @Inject(ORG_PURGE) private readonly orgPurge: OrgPurge,
    @Inject(LIFECYCLE_CONFIG) private readonly config: LifecycleConfig,
  ) {}

  async run(): Promise<LifecycleSummary> {
    const summary: LifecycleSummary = {
      ran: false,
      noticesSent: 0,
      noticeFailures: 0,
      purgeCandidates: 0,
      purged: 0,
      artifactsDeleted: 0,
      artifactsKept: 0,
      eventsDeleted: 0,
    };
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(${LIFECYCLE_LOCK_KEY}::bigint) AS locked`;
        if (row?.locked !== true) {
          return;
        }
        summary.ran = true;
        await this.step("notices", () => this.sendNotices(summary));
        await this.step("purge", () => this.purgeExpired(summary));
        await this.step("retention", () => this.deleteOldEvents(summary));
      },
      { maxWait: 10_000, timeout: 30 * 60 * 1000 },
    );
    return summary;
  }

  private async step(name: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch {
      this.logger.error("Lifecycle step " + name + " failed.");
      await this.alerts.send("job.step_failed", name, {});
    }
  }

  private async *organizations(where?: Prisma.OrganizationWhereInput): AsyncGenerator<OrganizationRow> {
    let cursor: { id: string } | undefined;
    for (;;) {
      const page = await this.prisma.organization.findMany({
        where,
        select: ORGANIZATION_SELECT,
        orderBy: { id: "asc" },
        take: ORGANIZATION_PAGE_SIZE,
        ...(cursor === undefined ? {} : { skip: 1, cursor }),
      });
      for (const row of page) {
        yield row;
      }
      if (page.length < ORGANIZATION_PAGE_SIZE) {
        break;
      }
      cursor = { id: page[page.length - 1].id };
    }
  }

  private async sendNotices(summary: LifecycleSummary): Promise<void> {
    const now = this.clock.now();
    for await (const org of this.organizations()) {
      let state;
      try {
        state = resolveState(org, org.subscription, now);
      } catch {
        await this.alerts.send("state.invalid", org.id, {});
        continue;
      }
      if (state.kind === "expired" && now.getTime() >= state.deletesAt.getTime()) {
        continue;
      }
      const due = latestDueNotice(scheduledNotices(state, org.subscription), now);
      if (due === null) {
        continue;
      }
      const claimed = await this.prisma.billingNotice.createMany({
        data: [{ organizationId: org.id, kind: due.kind, periodEndsAt: due.periodEndsAt }],
        skipDuplicates: true,
      });
      if (claimed.count === 0) {
        continue;
      }
      const owners = await this.prisma.member.findMany({
        where: { organizationId: org.id, role: "owner" },
        select: { user: { select: { email: true } } },
      });
      const endsAt = due.periodEndsAt;
      const deletesAt = state.kind === "expired" ? state.deletesAt : addDays(endsAt, DELETE_AFTER_DAYS);
      const message = buildNotice(due.kind, {
        organizationName: org.name,
        endsAt,
        deletesAt,
        billingUrl: this.config.billingUrl,
      });
      let sent = 0;
      for (const owner of owners) {
        try {
          await this.email.send({
            to: owner.user.email,
            subject: message.subject,
            text: message.text,
            html: message.html,
            purpose: "Notice email",
          });
          sent += 1;
        } catch {
          this.logger.warn("Notice " + due.kind + " for organization " + org.id + " failed for one owner.");
        }
      }
      if (sent === 0) {
        await this.prisma.billingNotice.deleteMany({
          where: { organizationId: org.id, kind: due.kind, periodEndsAt: due.periodEndsAt },
        });
        summary.noticeFailures += 1;
        if (owners.length === 0) {
          await this.alerts.send("notice.no_owner", org.id, { organizationId: org.id });
        }
        continue;
      }
      summary.noticesSent += sent;
    }
  }

  private async purgeExpired(summary: LifecycleSummary): Promise<void> {
    const now = this.clock.now();
    const marker = await this.prisma.billingGrantRun.findFirst({
      orderBy: { ranAt: "asc" },
      select: { ranAt: true },
    });
    if (marker === null) {
      this.logger.warn("Purge skipped: the grant run marker is missing.");
      await this.alerts.send("purge.marker_missing", "job", {});
      return;
    }
    const candidates: string[] = [];
    for await (const org of this.organizations({ artifacts: { some: {} } })) {
      let state;
      try {
        state = resolveState(org, org.subscription, now);
      } catch {
        await this.alerts.send("state.invalid", org.id, {});
        continue;
      }
      if (state.kind !== "expired" || state.deletesAt.getTime() > now.getTime()) {
        continue;
      }
      if (org.subscription === null && org.createdAt.getTime() < marker.ranAt.getTime()) {
        await this.alerts.send("purge.predates_grant_run", org.id, { organizationId: org.id });
        continue;
      }
      candidates.push(org.id);
    }
    summary.purgeCandidates = candidates.length;
    if (candidates.length > this.config.purgeMaxOrganizations) {
      await this.alerts.send("purge.cap_exceeded", "job", {
        organizations: candidates.length,
        cap: this.config.purgeMaxOrganizations,
      });
    }
    const batch = candidates.slice(0, this.config.purgeMaxOrganizations);
    if (!this.config.purgeLive) {
      let artifacts = 0;
      for (const id of batch) {
        artifacts += await this.orgPurge.countArtifacts(id);
      }
      this.logger.log("Purge dry run: " + batch.length + " organizations, " + artifacts + " artifacts. Nothing was deleted.");
      if (batch.length > 0) {
        await this.alerts.send("purge.dry_run", "job", { organizations: batch.length, artifacts });
      }
      return;
    }
    for (const id of batch) {
      // Check again just before deleting, with fresh rows and the current time.
      const fresh = await this.prisma.organization.findUnique({ where: { id }, select: ORGANIZATION_SELECT });
      if (fresh === null) {
        continue;
      }
      const checkedAt = this.clock.now();
      let state;
      try {
        state = resolveState(fresh, fresh.subscription, checkedAt);
      } catch {
        continue;
      }
      if (state.kind !== "expired" || state.deletesAt.getTime() > checkedAt.getTime()) {
        continue;
      }
      if (fresh.subscription === null && fresh.createdAt.getTime() < marker.ranAt.getTime()) {
        continue;
      }
      try {
        const result = await this.orgPurge.purge(id);
        summary.purged += 1;
        summary.artifactsDeleted += result.deleted;
        summary.artifactsKept += result.kept;
        this.logger.log("Purged organization " + id + ": " + result.deleted + " artifacts deleted, " + result.kept + " kept at " + checkedAt.toISOString() + ".");
        if (result.kept > 0) {
          await this.alerts.send("purge.kept", id, { organizationId: id, kept: result.kept });
        }
      } catch {
        this.logger.error("Purge failed for organization " + id + ".");
        await this.alerts.send("purge.failed", id, { organizationId: id });
      }
    }
  }

  private async deleteOldEvents(summary: LifecycleSummary): Promise<void> {
    const cutoff = addDays(this.clock.now(), -EVENT_RETENTION_DAYS);
    const result = await this.prisma.billingEvent.deleteMany({
      where: { processedAt: { not: null, lt: cutoff } },
    });
    summary.eventsDeleted = result.count;
    if (result.count > 0) {
      this.logger.log("Deleted " + result.count + " processed event rows older than " + EVENT_RETENTION_DAYS + " days.");
    }
  }
}
