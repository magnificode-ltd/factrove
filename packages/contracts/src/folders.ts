import { z } from "zod";
import { ARTIFACT_NAME_MESSAGE, artifactNameValueSchema, normalizeArtifactName } from "./artifact-name.js";

const folderAccessTypeSchema = z.enum(["private", "org_shared"]);

export const MAX_FOLDER_DEPTH = 5;
export const MAX_FOLDERS_PER_ORGANIZATION = 200;

export const FOLDER_NOT_FOUND_MESSAGE = "Folder was not found.";
export const FOLDER_NOT_EMPTY_MESSAGE = "This folder is not empty.";
export const FOLDER_NAME_TAKEN_MESSAGE = "A folder with that name already exists here.";
export const FOLDER_LIMIT_MESSAGE = "This organization already has 200 folders.";
export const FOLDER_DEPTH_MESSAGE = "A folder can be nested at most 5 levels deep.";
export const FOLDER_CYCLE_MESSAGE = "A folder cannot be moved into itself.";
export const FOLDER_PARENT_MESSAGE =
  "A folder can only be nested under a folder in the same organization with the same access.";
export const ARTIFACT_FOLDER_MESSAGE = "That artifact cannot be placed in this folder.";

export const CREATE_FOLDER_REQUEST_MESSAGE =
  'Send { "name": "<folder name>" }. accessType is private or org_shared and defaults to private. parentId is a folder id or null. The name is one line of 1 to 120 characters.';

export const RENAME_FOLDER_REQUEST_MESSAGE =
  'Send { "name": "<folder name>" }. The name is one line of 1 to 120 characters.';

export const MOVE_FOLDER_REQUEST_MESSAGE =
  'Send { "parentId": "<folder id>" } or { "parentId": null }.';

export const MOVE_ARTIFACT_REQUEST_MESSAGE =
  'Send { "folderId": "<folder id>" } or { "folderId": null }.';

const folderNameSchema = z.string().superRefine((value, ctx) => {
  if (normalizeArtifactName(value) === null) {
    ctx.addIssue(ARTIFACT_NAME_MESSAGE);
  }
});

export const folderDtoSchema = z.object({
  id: z.string().uuid(),
  creatorUserId: z.string(),
  organizationId: z.string(),
  accessType: folderAccessTypeSchema,
  parentId: z.string().uuid().nullable(),
  name: artifactNameValueSchema(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true })
});

export const folderEnvelopeSchema = z.object({ folder: folderDtoSchema });
export const folderListEnvelopeSchema = z.object({ items: z.array(folderDtoSchema) });

export const createFolderRequestSchema = z
  .object({
    name: folderNameSchema,
    accessType: folderAccessTypeSchema.optional(),
    parentId: z.string().uuid().nullable().optional()
  })
  .strict();

export const renameFolderRequestSchema = z
  .object({
    name: folderNameSchema
  })
  .strict();

export const moveFolderRequestSchema = z
  .object({
    parentId: z.string().uuid().nullable()
  })
  .strict();

export const moveArtifactRequestSchema = z
  .object({
    folderId: z.string().uuid().nullable()
  })
  .strict();

export const artifactFolderQuerySchema = z.union([z.literal("root"), z.string().uuid()]);

export type FolderDto = z.infer<typeof folderDtoSchema>;
export type FolderEnvelope = z.infer<typeof folderEnvelopeSchema>;
export type FolderListEnvelope = z.infer<typeof folderListEnvelopeSchema>;
export type CreateFolderRequest = z.infer<typeof createFolderRequestSchema>;
export type RenameFolderRequest = z.infer<typeof renameFolderRequestSchema>;
export type MoveFolderRequest = z.infer<typeof moveFolderRequestSchema>;
export type MoveArtifactRequest = z.infer<typeof moveArtifactRequestSchema>;
