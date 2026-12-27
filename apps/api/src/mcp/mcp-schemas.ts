import * as z from "zod";
import { MCP_GET_MAX_BYTES } from "./mcp-content.js";

const formatSchema = z.enum(["html", "markdown"]);
const typeSchema = z.enum(["tech_spec", "general"]);
const accessSchema = z.enum(["private", "org_shared"]);
const viewSchema = z.enum(["mine", "org"]);
const idSchema = z.string().uuid();

export const uploadInputSchema = z.strictObject({
  content: z.string().describe("Inline HTML or Markdown text. Not a file path."),
  format: formatSchema.describe("html or markdown."),
  name: z.string().optional().describe("Library name. One line of 1 to 120 characters."),
  type: typeSchema.optional().describe("tech_spec or general. Defaults to general."),
  access: accessSchema.optional().describe("private or org_shared. Defaults to private."),
  project: idSchema.optional().describe("Optional project UUID in the API key's organization. Omit to create an unlinked artifact."),
});

export const replaceInputSchema = z.strictObject({
  id: idSchema,
  content: z.string().describe("Inline HTML or Markdown text that replaces the stored bytes."),
  format: formatSchema.describe("html or markdown."),
  name: z.string().optional().describe("Library name to set with this replace. Omit to keep the current name."),
});

export const listInputSchema = z.strictObject({
  view: viewSchema.optional().describe("mine or org. Defaults to mine."),
  type: typeSchema.optional().describe("When set, only artifacts of this type."),
  project: idSchema.optional().describe("Optional project UUID in the API key's organization. When set, only artifacts linked to that project."),
});

export const getInputSchema = z.strictObject({
  id: idSchema,
  format: formatSchema.optional().describe("html or markdown. Omit to read the stored bytes. Conversion is done by the API."),
  offset_bytes: z.number().int().nonnegative().optional().describe("Byte offset into the content. Defaults to 0."),
  max_bytes: z.number().int().min(1).max(MCP_GET_MAX_BYTES).optional()
    .describe(`Maximum bytes to return. Defaults to ${MCP_GET_MAX_BYTES}.`),
});

export const contextInputSchema = z.strictObject({});

export const idInputSchema = z.strictObject({
  id: idSchema,
});

export const renameInputSchema = z.strictObject({
  id: idSchema,
  name: z.string().describe("Library name. One line of 1 to 120 characters."),
});

export const artifactSummarySchema = z.strictObject({
  id: idSchema,
  name: z.string().nullable(),
  project_id: idSchema.nullable(),
  type: typeSchema,
  access: accessSchema,
  format: formatSchema,
  viewer_url: z.string(),
});

export const uploadOutputSchema = artifactSummarySchema;

export const listOutputSchema = z.strictObject({
  items: z.array(artifactSummarySchema),
});

export const getOutputSchema = z.strictObject({
  id: idSchema,
  format: formatSchema,
  content: z.string(),
  total_bytes: z.number().int().nonnegative(),
  sha256: z.string(),
  next_offset_bytes: z.number().int().nonnegative().nullable(),
  untrusted: z.literal(true),
});

export const contextOutputSchema = z.strictObject({
  api_origin: z.string(),
  public_base_url: z.string(),
  user: z.strictObject({
    id: z.string(),
    name: z.string(),
  }),
  organization: z.strictObject({
    id: z.string(),
    name: z.string(),
  }),
});

export const shareOutputSchema = z.strictObject({
  shared: z.boolean(),
  share_url: z.string().nullable(),
  password_protected: z.boolean(),
});

export const deleteOutputSchema = z.strictObject({
  id: idSchema,
  deleted: z.literal(true),
});
