import { z } from "zod";

export const REMOVE_MEMBER_REQUEST_MESSAGE =
  'Send { "artifacts": "transfer", "recipientMemberId", "privateArtifacts" } or { "artifacts": "delete" }. privateArtifacts is keep_private or share_with_org.';

export const memberRemovalArtifactCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    private: z.number().int().nonnegative(),
    orgShared: z.number().int().nonnegative(),
    withPublicLink: z.number().int().nonnegative(),
  })
  .strict();

export const memberRemovalPreviewSchema = z
  .object({
    member: z
      .object({
        id: z.string(),
        name: z.string(),
      })
      .strict(),
    artifacts: memberRemovalArtifactCountsSchema,
  })
  .strict();

export const removeMemberTransferRequestSchema = z
  .object({
    artifacts: z.literal("transfer"),
    recipientMemberId: z.string().trim().min(1).max(200),
    privateArtifacts: z.enum(["keep_private", "share_with_org"]),
  })
  .strict();

export const removeMemberDeleteRequestSchema = z
  .object({
    artifacts: z.literal("delete"),
  })
  .strict();

export const removeMemberRequestSchema = z.discriminatedUnion("artifacts", [
  removeMemberTransferRequestSchema,
  removeMemberDeleteRequestSchema,
]);

export const memberRemovalTransferResultSchema = z
  .object({
    action: z.literal("transfer"),
    count: z.number().int().nonnegative(),
    recipientMemberId: z.string(),
  })
  .strict();

export const memberRemovalDeleteResultSchema = z
  .object({
    action: z.literal("delete"),
    count: z.number().int().nonnegative(),
    failedToDelete: z.number().int().nonnegative(),
    supportEmail: z.string().min(1),
  })
  .strict();

export const memberRemovalResultSchema = z
  .object({
    removed: z.literal(true),
    artifacts: z.discriminatedUnion("action", [memberRemovalTransferResultSchema, memberRemovalDeleteResultSchema]),
  })
  .strict();

export type MemberRemovalPreview = z.infer<typeof memberRemovalPreviewSchema>;
export type RemoveMemberRequest = z.infer<typeof removeMemberRequestSchema>;
export type MemberRemovalResult = z.infer<typeof memberRemovalResultSchema>;
