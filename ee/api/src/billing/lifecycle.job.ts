// runs daily under a database advisory lock so only one instance works;
// sends due notices to every owner, purges expired organizations
// whose owners were warned at least a week earlier
// (dry run unless BILLING_PURGE_LIVE=true), deletes old processed event
// rows; logs ids and counts only, never email addresses or payloads.

import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { LIFECYCLE_LOCK_KEY } from "@factrove/api/dist/organizations/purge.js";
import { EMAIL_SENDER, type EmailSender } from "@factrove/api/dist/mail/email-sender.js";
import { BillingAlerts } from "./alerts.js";
import { BillingService } from "./billing.service.js";
import { BillingReconciliation, purgeStateFingerprint } from "./reconciliation.js";
import { CLOCK, type Clock } from "./clock.js";
import { LIFECYCLE_CONFIG, type LifecycleConfig } from "./lifecycle-config.js";
import { buildNotice, latestDueNotice, scheduledNotices } from "./notices.js";
import { addDays, resolveState, type OrganizationState } from "./plan-entitlements.js";
import { GRANT_ENDS_AT } from "./grant.js";
import { DELETE_AFTER_DAYS } from "./plans.js";
import { ORG_PURGE, type OrgPurge, type Recheck } from "./purge-port.js";

export { LIFECYCLE_LOCK_KEY };
export const EVENT_RETENTION_DAYS = 90;
export const ORGANIZATION_PAGE_SIZE = 100;

const ORGANIZATION_HAS_CONTENT: Prisma.OrganizationWhereInput = {
  OR: [
    { artifacts: { some: {} } },
    { projects: { some: {} } },
  ],
};

export type LifecycleSummary = {
  ran: boolean;
  budgetExceeded: boolean;
  noticesSent: number;
  noticeFailures: number;
  purgeCandidates: number;
  purgeDeferred: number;
  purged: number;
  artifactsDeleted: number;
  artifactsKept: number;
  eventsDeleted: number;
  reconciliationChecked: number;
  reconciliationRepaired: number;
  reconciliationFailed: number;
  unprocessedEvents: number;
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
      pendingSeatLimit: true,
      pendingSeatLimitAt: true,
      currentPeriodEnd: true,
      verifiedPaidThrough: true,
      provider: true,
      providerUpdatedAt: true,
      pausedAt: true,
      deletesAt: true,
    },
  },
} satisfies Prisma.OrganizationSelect;

type OrganizationRow = Prisma.OrganizationGetPayload<{ select: typeof ORGANIZATION_SELECT }>;

type PurgeVerdict = "eligible" | "not_due" | "predates_marker" | "inconsistent";
const DELETION_KINDS = ["access_ended", "deletion_7d", "deletion_1d"];
const DAY_MS = 24 * 60 * 60 * 1000;
export const WARNING_LEAD_DAYS = 7;
// sentAt of a claimed notice that no owner is known to have received. A notice counts as a
// warning only once deliveredAt is set after the sends, so a run that dies mid-send cannot make an
// organization purgeable.
const UNSENT_AT = new Date("9999-01-01T00:00:00Z");
// No purge this soon after a deletion notice, so a final notice sent late still comes well ahead of it.
const NOTICE_HOLD_MS = 20 * 60 * 60 * 1000;

// The deletion date to state and to honour: never sooner than a week after the first warning.
function honouredDeletionAt(deletesAt: Date, warnedAt: Date): Date {
  const earliest = addDays(warnedAt, WARNING_LEAD_DAYS);
  return earliest.getTime() > deletesAt.getTime() ? earliest : deletesAt;
}

@Injectable()
export class LifecycleJob {
  private deadline = 0;
  // The database session that holds the lifecycle lock for the current run.
  private lockPid = -1;
  private readonly logger = new Logger("LifecycleJob");

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(BillingAlerts) private readonly alerts: BillingAlerts,
    @Inject(ORG_PURGE) private readonly orgPurge: OrgPurge,
    @Inject(LIFECYCLE_CONFIG) private readonly config: LifecycleConfig,
    @Inject(BillingReconciliation) private readonly reconciliation: BillingReconciliation,
    @Inject(BillingService) private readonly billing: BillingService,
  ) {}

  async run(): Promise<LifecycleSummary> {
    const summary = await this.runLocked(async (summary, runStartedAt) => {
      await this.step("expiry", () => this.expireCheckouts(summary, runStartedAt), summary);
      await this.step("notices", () => this.sendNotices(summary), summary);
      await this.step("events", () => this.billing.processPendingEvents(this.deadline), summary);
      await this.step("reconcile", () => this.reconcile(summary, runStartedAt), summary);
      await this.step("retention", () => this.deleteOldEvents(summary), summary);
    });
    if (summary.ran) {
      await this.step("purge", () => this.purgeExpired(summary), summary);
    }
    return summary;
  }

  async runExpiry(): Promise<LifecycleSummary> {
    return this.runLocked(async (summary, runStartedAt) => {
      await this.step("expiry", () => this.expireCheckouts(summary, runStartedAt), summary);
    });
  }

  private emptySummary(): LifecycleSummary {
    return {
      ran: false,
      budgetExceeded: false,
      noticesSent: 0,
      noticeFailures: 0,
      purgeCandidates: 0,
      purgeDeferred: 0,
      purged: 0,
      artifactsDeleted: 0,
      artifactsKept: 0,
      eventsDeleted: 0,
      reconciliationChecked: 0,
      reconciliationRepaired: 0,
      reconciliationFailed: 0,
      unprocessedEvents: 0,
    };
  }

  private async runLocked(
    work: (summary: LifecycleSummary, runStartedAt: number) => Promise<void>,
  ): Promise<LifecycleSummary> {
    const summary = this.emptySummary();
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(${LIFECYCLE_LOCK_KEY}::bigint) AS locked`;
        if (row?.locked !== true) {
          return;
        }
        summary.ran = true;
        const [session] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        this.lockPid = session?.pid ?? -1;
        const runStartedAt = Date.now();
        this.deadline = runStartedAt + this.config.runBudgetMs;
        await work(summary, runStartedAt);
      },
      { maxWait: 10_000, timeout: 30 * 60 * 1000 },
    );
    return summary;
  }

  // The lock lives as long as the transaction that holds it. Past the budget no new work starts, so a slow
  // run never keeps working after its lock could have been released.
  private overBudget(summary: LifecycleSummary): boolean {
    if (Date.now() > this.deadline) {
      summary.budgetExceeded = true;
      return true;
    }
    return false;
  }

  // True only while the session that took the lifecycle lock still holds it. A lost lock (restart,
  // failover, timeout) makes this false, so no new irreversible work starts.
  private async lockHeld(db: Pick<Prisma.TransactionClient, "$queryRaw">): Promise<boolean> {
    const [row] = await db.$queryRaw<{ held: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 1
          AND classid = 0::oid AND objid = ${LIFECYCLE_LOCK_KEY}::oid AND pid = ${this.lockPid}::int
      ) AS held`;
    return row?.held === true && Date.now() <= this.deadline;
  }

  // A failed check counts as lock lost: the run stops instead of sending on a doubt.
  private async lockHeldSafe(): Promise<boolean> {
    try {
      return await this.lockHeld(this.prisma);
    } catch {
      return false;
    }
  }

  // Deletes by the claim's own id, so a retry can never remove a claim made by another run.
  private async releaseClaim(organizationId: string, claimId: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.prisma.billingNotice.deleteMany({ where: { id: claimId, organizationId } });
        return;
      } catch {
        this.logger.warn("Releasing a notice claim for organization " + organizationId + " failed, attempt " + (attempt + 1) + ".");
      }
    }
    await this.alerts.send("notice.claim_stuck", organizationId, { organizationId });
  }

  private async step(name: string, work: () => Promise<void>, summary: LifecycleSummary): Promise<void> {
    if (this.overBudget(summary)) {
      return;
    }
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

  private verdict(org: OrganizationRow, markerAt: Date, now: Date): PurgeVerdict {
    let state;
    try {
      state = resolveState(org, org.subscription, now);
    } catch {
      return "inconsistent";
    }
    if (state.kind !== "expired") {
      return "not_due";
    }
    if (!Number.isFinite(state.endsAt.getTime()) || !Number.isFinite(state.deletesAt.getTime())) {
      return "inconsistent";
    }
    // A stored deletion date can only extend the grace period, never shorten it.
    if (state.deletesAt.getTime() < addDays(state.endsAt, DELETE_AFTER_DAYS).getTime()) {
      return "inconsistent";
    }
    // A grant row that ends before the fixed grant date was not written by the grant script.
    if (org.subscription !== null && org.subscription.provider === "grant" && org.subscription.currentPeriodEnd !== null && org.subscription.currentPeriodEnd.getTime() < GRANT_ENDS_AT.getTime()) {
      return "inconsistent";
    }
    // A canceled row with no recorded paid-period end has no verified access end.
    if (org.subscription !== null && org.subscription.provider !== "grant" && org.subscription.status === "canceled" && org.subscription.verifiedPaidThrough === null) {
      return "inconsistent";
    }
    if (state.deletesAt.getTime() > now.getTime()) {
      return "not_due";
    }
    if (org.subscription === null && org.createdAt.getTime() < markerAt.getTime()) {
      return "predates_marker";
    }
    return "eligible";
  }

  // When the owners were first sent a delivered deletion warning for this access period, or null.
  private async firstWarningAt(db: Pick<Prisma.TransactionClient, "billingNotice">, organizationId: string, periodEndsAt: Date): Promise<Date | null> {
    const notice = await db.billingNotice.findFirst({
      where: {
        organizationId,
        periodEndsAt,
        kind: { in: DELETION_KINDS },
        deliveredAt: { not: null },
        sentAt: { lt: UNSENT_AT },
      },
      orderBy: { deliveredAt: "asc" },
      select: { deliveredAt: true },
    });
    return notice?.deliveredAt ?? null;
  }

  // verdict, plus the requirement that the owners were warned long enough ago.
  private async purgeVerdict(db: Pick<Prisma.TransactionClient, "billingNotice">, org: OrganizationRow, markerAt: Date, now: Date): Promise<PurgeVerdict> {
    const verdict = this.verdict(org, markerAt, now);
    if (verdict !== "eligible") {
      return verdict;
    }
    const { endsAt, deletesAt } = resolveState(org, org.subscription, now) as Extract<OrganizationState, { kind: "expired" }>;
    const warnedAt = await this.firstWarningAt(db, org.id, endsAt);
    if (warnedAt === null || honouredDeletionAt(deletesAt, warnedAt).getTime() > now.getTime()) {
      return "not_due";
    }
    const recent = await db.billingNotice.findFirst({
      where: {
        organizationId: org.id,
        periodEndsAt: endsAt,
        kind: { in: DELETION_KINDS },
        deliveredAt: { not: null, gt: new Date(now.getTime() - NOTICE_HOLD_MS) },
        sentAt: { lt: UNSENT_AT },
      },
      select: { id: true },
    });
    return recent === null ? "eligible" : "not_due";
  }

  private async sendNotices(summary: LifecycleSummary): Promise<void> {
    const marker = await this.prisma.billingGrantRun.findFirst({ orderBy: { ranAt: "asc" }, select: { ranAt: true } });
    for await (const org of this.organizations()) {
      if (this.overBudget(summary)) {
        return;
      }
      // One instant per organization: it dates the schedule, the stated deletion and the record.
      const now = this.clock.now();
      let state;
      try {
        state = resolveState(org, org.subscription, now);
      } catch {
        await this.alerts.send("state.invalid", org.id, {});
        continue;
      }
      if (state.kind === "expired" && Number.isFinite(state.deletesAt.getTime())) {
        const warnedAt = await this.firstWarningAt(this.prisma, org.id, state.endsAt);
        // Without a warning yet, a near or passed date moves out, and the schedule moves with it.
        const deletesAt = honouredDeletionAt(state.deletesAt, warnedAt ?? now);
        if (warnedAt !== null && now.getTime() >= deletesAt.getTime()) {
          continue;
        }
        state = { ...state, deletesAt };
      }
      const due = latestDueNotice(scheduledNotices(state, org.subscription), now);
      if (due === null) {
        continue;
      }
      // Never announce a deletion date that the purge will not honor.
      if (
        DELETION_KINDS.includes(due.kind) &&
        (marker === null || (org.subscription === null && org.createdAt.getTime() < marker.ranAt.getTime()) || this.verdict(org, marker.ranAt, now) === "inconsistent")
      ) {
        continue;
      }
      // With nothing to delete there are no reminders, which includes the late first warning (always a
      // deletion_7d). Nothing is recorded, so content that turns up later is warned about before any purge.
      if (
        (due.kind === "deletion_7d" || due.kind === "deletion_1d") &&
        (await this.prisma.organization.findFirst({
          where: { id: org.id, ...ORGANIZATION_HAS_CONTENT },
          select: { id: true },
        })) === null
      ) {
        continue;
      }
      if (!(await this.lockHeldSafe())) {
        summary.budgetExceeded = true;
        return;
      }
      const claimId = (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID();
      // Clear a claim that an interrupted run left unsent, so it is tried again.
      await this.prisma.billingNotice.deleteMany({
        where: { organizationId: org.id, kind: due.kind, periodEndsAt: due.periodEndsAt, sentAt: UNSENT_AT },
      });
      // A legacy row has no delivery confirmation and blocks the unique key. Remove that one
      // unconfirmed row before claiming the notice so the owners are warned again.
      await this.prisma.billingNotice.deleteMany({
        where: {
          organizationId: org.id,
          kind: due.kind,
          periodEndsAt: due.periodEndsAt,
          deliveredAt: null,
          sentAt: { not: UNSENT_AT },
        },
      });
      const claimed = await this.prisma.billingNotice.createMany({
        data: [{ id: claimId, organizationId: org.id, kind: due.kind, periodEndsAt: due.periodEndsAt, sentAt: UNSENT_AT }],
        skipDuplicates: true,
      });
      if (claimed.count === 0) {
        continue;
      }
      let owners;
      try {
        owners = await this.prisma.member.findMany({
        where: { organizationId: org.id, role: "owner" },
        select: { user: { select: { email: true } } },
        });
      } catch {
        // Nothing was sent, so release the claim and let the next run try again.
        await this.releaseClaim(org.id, claimId);
        summary.noticeFailures += 1;
        continue;
      }
      const endsAt = due.periodEndsAt;
      const deletesAt = state.kind === "expired" ? state.deletesAt : addDays(endsAt, DELETE_AFTER_DAYS);
      const message = buildNotice(due.kind, {
        organizationName: org.name,
        endsAt,
        deletesAt,
        billingUrl: this.config.billingUrl,
      });
      let sent = 0;
      let aborted = false;
      for (const owner of owners) {
        // Check the lock right before every send, so nothing is sent after the lock is lost.
        if (!(await this.lockHeldSafe())) {
          aborted = true;
          break;
        }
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
        await this.releaseClaim(org.id, claimId);
        if (aborted) {
          summary.budgetExceeded = true;
          return;
        }
        summary.noticeFailures += 1;
        if (owners.length === 0) {
          await this.alerts.send("notice.no_owner", org.id, { organizationId: org.id });
        } else {
          await this.alerts.send("notice.undelivered", org.id, { organizationId: org.id });
        }
        continue;
      }
      const deliveredAt = this.clock.now();
      try {
        await this.prisma.billingNotice.updateMany({
          where: { id: claimId, organizationId: org.id },
          data: { sentAt: deliveredAt, deliveredAt },
        });
      } catch {
        // The claim stays unconfirmed: the next run sends again, and nothing is purged on it.
        await this.alerts.send("notice.claim_stuck", org.id, { organizationId: org.id });
      }
      summary.noticesSent += sent;
      if (sent < owners.length) {
        // The notice stays recorded, so the owners who did not get it are not retried. Tell the Cloud team.
        await this.alerts.send("notice.partial", org.id, { organizationId: org.id, count: owners.length - sent });
      }
      if (aborted) {
        summary.budgetExceeded = true;
        return;
      }
    }
  }

  private async expireCheckouts(summary: LifecycleSummary, runStartedAt: number): Promise<void> {
    const expiryDeadline = Math.min(
      this.deadline,
      runStartedAt + Math.floor(this.config.runBudgetMs / 2),
    );
    const result = await this.reconciliation.expireCheckouts({ deadline: expiryDeadline });
    summary.reconciliationChecked += result.checked;
    summary.reconciliationRepaired += result.repaired;
    summary.reconciliationFailed += result.failed;
  }

  private async reconcile(summary: LifecycleSummary, runStartedAt: number): Promise<void> {
    const reconcileDeadline = Math.min(
      this.deadline,
      runStartedAt + Math.floor(this.config.runBudgetMs / 2),
    );
    const result = await this.reconciliation.reconcileSubscriptions({ deadline: reconcileDeadline });
    summary.reconciliationChecked += result.checked;
    summary.reconciliationRepaired += result.repaired;
    summary.reconciliationFailed += result.failed;
    summary.unprocessedEvents = await this.reconciliation.checkUnprocessed();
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
    for await (const org of this.organizations(ORGANIZATION_HAS_CONTENT)) {
      if (this.overBudget(summary)) {
        return;
      }
      const verdict = await this.purgeVerdict(this.prisma, org, marker.ranAt, now);
      if (verdict === "inconsistent") {
        await this.alerts.send("purge.inconsistent_row", org.id, { organizationId: org.id });
      } else if (verdict === "predates_marker") {
        await this.alerts.send("purge.predates_grant_run", org.id, { organizationId: org.id });
      } else if (verdict === "eligible") {
        candidates.push(org.id);
      }
    }
    summary.purgeCandidates = candidates.length;
    if (candidates.length > this.config.purgeMaxOrganizations) {
      await this.alerts.send("purge.cap_exceeded", "job", {
        organizations: candidates.length,
        cap: this.config.purgeMaxOrganizations,
      });
    }
    // Start at a different candidate each day, so one that keeps failing cannot take every slot.
    const offset = candidates.length === 0 ? 0 : Math.floor(now.getTime() / DAY_MS) % candidates.length;
    const batch = [...candidates.slice(offset), ...candidates.slice(0, offset)].slice(0, this.config.purgeMaxOrganizations);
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
      if (this.overBudget(summary)) {
        return;
      }
      const confirmation = await this.reconciliation.confirmForPurgeWithFingerprint(id, this.deadline);
      if (!confirmation.ok || confirmation.fingerprint === undefined) {
        summary.purgeDeferred += 1;
        this.logger.log("Purge deferred for organization " + id + ": provider reconciliation was not confirmed.");
        await this.alerts.send("purge.reconcile_unconfirmed", id, { organizationId: id });
        continue;
      }
      const fingerprint = confirmation.fingerprint;
      // Runs inside the organization lock, right before the content is claimed, with fresh rows.
      const recheck: Recheck = async (db) => {
        const fresh = await db.organization.findUnique({ where: { id }, select: ORGANIZATION_SELECT });
        if (
          fresh === null ||
          (await this.purgeVerdict(db, fresh, marker.ranAt, this.clock.now())) !== "eligible"
        ) {
          return false;
        }
        // Checkout and subscription writes take the same organization advisory lock, so once the
        // fingerprint matches under the claim lock no checkout can commit until the claim ends.
        try {
          const creating = await db.billingCheckoutIntent.findFirst({
            where: { organizationId: id, status: "creating" },
            select: { id: true },
          });
          if (creating !== null) {
            return false;
          }
          if ((await purgeStateFingerprint(db, id)) !== fingerprint) {
            return false;
          }
          return true;
        } catch {
          return false;
        }
      };
      try {
        const result = await this.orgPurge.purge(
          id,
          recheck,
          () => this.overBudget(summary),
          () => Date.now() > this.deadline,
        );
        if (result === null) {
          this.logger.log("Purge skipped for organization " + id + ": it is no longer eligible.");
          continue;
        }
        summary.purged += 1;
        summary.artifactsDeleted += result.deleted;
        summary.artifactsKept += result.kept;
        this.logger.log("Purged organization " + id + ": " + result.deleted + " artifacts deleted, " + result.kept + " kept at " + this.clock.now().toISOString() + ".");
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
    if (!(await this.lockHeld(this.prisma))) {
      summary.budgetExceeded = true;
      return;
    }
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
