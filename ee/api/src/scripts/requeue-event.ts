// Operator-only utility: resets a dead-lettered billing event for retry while keeping its deduplication row.
import { PrismaClient } from "@prisma/client";

declare const process: { argv: string[]; exit(code: number): never };

const provider = process.argv[2];
const providerEventId = process.argv[3];

if (provider === undefined || providerEventId === undefined) {
  console.error("Usage: node dist/scripts/requeue-event.js <provider> <providerEventId>");
  process.exit(1);
}

const prisma = new PrismaClient();
try {
  const result = await prisma.billingEvent.updateMany({
    where: {
      provider,
      providerEventId,
      processedAt: null,
      failedAt: { not: null },
    },
    data: {
      failedAt: null,
      attempts: 0,
      nextAttemptAt: null,
      lockedUntil: null,
    },
  });
  console.log(result.count === 1 ? "requeued" : "no dead-lettered event matched");
} finally {
  await prisma.$disconnect();
}
