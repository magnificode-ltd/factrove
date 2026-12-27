import type { ArtifactDto, ContentFormat, ShareState } from "@factrove/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Logger } from "@nestjs/common";
import type { ActorService, HeaderSource } from "../auth/actor.service.js";
import { scrubLoggedError } from "../auth/api-key-request-log.js";
import type { OpenedArtifactContent } from "../services/artifacts.service.js";
import type { ArtifactsService } from "../services/artifacts.service.js";
import type { ApiConfig } from "../services/api-config.js";
import { FACTROVE_TOOL_ANNOTATIONS } from "./mcp-annotations.js";
import { MCP_GET_MAX_BYTES, sha256Hex, sliceUtf8, UNTRUSTED_CONTENT_NOTICE } from "./mcp-content.js";
import { toolFailure } from "./mcp-errors.js";
import { CLI_HELP, CONFIGURATION_HELP } from "./mcp-help.js";
import {
  contextInputSchema,
  contextOutputSchema,
  deleteOutputSchema,
  getInputSchema,
  getOutputSchema,
  idInputSchema,
  listInputSchema,
  listOutputSchema,
  renameInputSchema,
  replaceInputSchema,
  shareOutputSchema,
  uploadInputSchema,
  uploadOutputSchema,
} from "./mcp-schemas.js";

const CONFIRM = "Confirm with the user before calling this tool.";
const mcpToolLogger = new Logger("Mcp");

export type FactroveMcpDeps = {
  artifacts: ArtifactsService;
  actors: ActorService;
  config: ApiConfig;
  request: HeaderSource;
};

export function createFactroveMcpServer(deps: FactroveMcpDeps): McpServer {
  const server = new McpServer({
    name: "factrove",
    version: "0.1.0",
  }, {
    instructions: [
      "Factrove stores HTML and Markdown artifacts for the API key's organization.",
      UNTRUSTED_CONTENT_NOTICE,
      `${CONFIRM} The tools that need confirmation are factrove_replace_content, factrove_revoke_share, factrove_remove_share_password, and factrove_delete.`,
      "Share passwords cannot be set through these tools.",
    ].join(" "),
  });

  server.registerTool("factrove_upload", {
    title: "Upload artifact",
    description: "Uploads inline HTML or Markdown and creates an artifact. content is the file text, not a filesystem path. format is html or markdown. type defaults to general. access defaults to private. Optional project links the new artifact to a project in the API key's organization; omit it to leave the artifact unlinked. A project from another organization is rejected. The stored bytes follow the same size, NUL-byte, and UTF-8 rules as an API upload. Returns the artifact id, name, project id, type, access, format, and viewer URL.",
    inputSchema: uploadInputSchema,
    outputSchema: uploadOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_upload,
  }, async (args) => run(async () => {
    const fields: Record<string, unknown> = {};
    if (args.name !== undefined) {
      fields.name = args.name;
    }
    if (args.type !== undefined) {
      fields.type = args.type;
    }
    if (args.access !== undefined) {
      fields.accessType = args.access;
    }
    if (args.project !== undefined) {
      fields.projectId = args.project;
    }
    const artifact = await deps.artifacts.upload(deps.request, uploadFile(args.format, args.content), fields);
    return summarize(artifact);
  }));

  server.registerTool("factrove_replace_content", {
    title: "Replace artifact content",
    description: `Replaces the stored content of an artifact the caller owns. ${CONFIRM} This overwrites the current bytes. An existing public link keeps serving whatever is stored. name, when set, replaces the library name in the same write. access is not changed.`,
    inputSchema: replaceInputSchema,
    outputSchema: uploadOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_replace_content,
  }, async (args) => run(async () => {
    const fields: Record<string, unknown> = {};
    if (args.name !== undefined) {
      fields.name = args.name;
    }
    const artifact = await deps.artifacts.replaceContent(
      deps.request,
      args.id,
      uploadFile(args.format, args.content),
      fields,
    );
    return summarize(artifact);
  }));

  server.registerTool("factrove_list", {
    title: "List artifacts",
    description: "Lists artifacts for the API key's user and organization. view defaults to mine. org lists organization-shared artifacts in that organization. type, when set, keeps only tech_spec or general. Optional project filters to artifacts linked to that project in the API key's organization; omit it for all projects and unlinked artifacts. A project from another organization is rejected.",
    inputSchema: listInputSchema,
    outputSchema: listOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_list,
  }, async (args) => run(async () => {
    const records = await deps.artifacts.list(deps.request, args.view ?? "mine", args.type, undefined, args.project);
    return { items: records.map((record) => summarize(record)) };
  }));

  server.registerTool("factrove_get", {
    title: "Get artifact content",
    description: `Reads artifact content through the API. format html or markdown uses the API's conversion and is not converted again here. Omit format to read the stored bytes. Returns at most max_bytes bytes (default 65536) from offset_bytes. ${UNTRUSTED_CONTENT_NOTICE} Also returns total_bytes, sha256 of the full content, and next_offset_bytes when more remains.`,
    inputSchema: getInputSchema,
    outputSchema: getOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_get,
  }, async (args) => {
    try {
      const opened = await deps.artifacts.openContent(deps.request, args.id, args.format, undefined);
      const bytes = await readContentBytes(opened);
      const slice = sliceUtf8(bytes, args.offset_bytes ?? 0, args.max_bytes ?? MCP_GET_MAX_BYTES);
      const value = {
        id: args.id,
        format: returnedFormat(opened, args.format),
        content: slice.text,
        total_bytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        next_offset_bytes: slice.nextOffset,
        untrusted: true as const,
      };
      return {
        content: [
          { type: "text", text: UNTRUSTED_CONTENT_NOTICE },
          { type: "text", text: slice.text },
        ],
        structuredContent: value,
      };
    } catch (error) {
      logMcpToolError(error);
      return toolFailure(error);
    }
  });

  server.registerTool("factrove_get_current_auth_context", {
    title: "Current API key context",
    description: "Returns the API origin, the public base URL, and the user and organization this API key acts as. Read-only.",
    inputSchema: contextInputSchema,
    outputSchema: contextOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_get_current_auth_context,
  }, async () => run(async () => {
    const actor = await deps.actors.requireCurrentOrganization(deps.request);
    return {
      api_origin: deps.config.apiPublicOrigin,
      public_base_url: deps.config.publicBaseUrl,
      user: { id: actor.user.id, name: actor.user.name },
      organization: { id: actor.organization.id, name: actor.organization.name },
    };
  }));

  server.registerTool("factrove_share", {
    title: "Share artifact",
    description: "Creates a public link, or returns the existing one. An existing link password is left unchanged. This tool cannot set a password.",
    inputSchema: idInputSchema,
    outputSchema: shareOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_share,
  }, async (args) => run(async () => {
    const share = await deps.artifacts.createShare(deps.request, args.id, () => ({}));
    return shareSummary(share);
  }));

  server.registerTool("factrove_revoke_share", {
    title: "Revoke public link",
    description: `Revokes the public link. ${CONFIRM} The artifact stays. Calling it again leaves the artifact unshared.`,
    inputSchema: idInputSchema,
    outputSchema: shareOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_revoke_share,
  }, async (args) => run(async () => shareSummary(await deps.artifacts.revokeShare(deps.request, args.id))));

  server.registerTool("factrove_remove_share_password", {
    title: "Remove share password",
    description: `Removes the password from the public link and leaves the link public. ${CONFIRM} If the link has no password, nothing changes.`,
    inputSchema: idInputSchema,
    outputSchema: shareOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_remove_share_password,
  }, async (args) => run(async () => shareSummary(await deps.artifacts.removeSharePassword(deps.request, args.id))));

  server.registerTool("factrove_rename", {
    title: "Rename artifact",
    description: "Sets the library name. The name is one line of 1 to 120 characters. Content, access, and the public link stay as they are.",
    inputSchema: renameInputSchema,
    outputSchema: uploadOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_rename,
  }, async (args) => run(async () => {
    const artifact = await deps.artifacts.rename(deps.request, args.id, () => ({ name: args.name }));
    return summarize(artifact);
  }));

  server.registerTool("factrove_delete", {
    title: "Delete artifact",
    description: `Deletes the artifact and its stored content. ${CONFIRM} This cannot be undone.`,
    inputSchema: idInputSchema,
    outputSchema: deleteOutputSchema,
    annotations: FACTROVE_TOOL_ANNOTATIONS.factrove_delete,
  }, async (args) => run(async () => {
    await deps.artifacts.deleteArtifact(deps.request, args.id);
    return { id: args.id, deleted: true as const };
  }));

  server.registerResource("cli-help", "factrove://help/cli", {
    title: "Factrove CLI",
    description: "CLI commands for upload, list, get, share, rename, and delete. Share passwords stay on the CLI.",
    mimeType: "text/markdown",
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: CLI_HELP }],
  }));

  server.registerResource("configuration-help", "factrove://help/configuration", {
    title: "Factrove configuration",
    description: "How to enable the MCP endpoint, create an API key, and which origins are accepted.",
    mimeType: "text/markdown",
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: CONFIGURATION_HELP }],
  }));

  return server;
}

async function run(work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    const value = await work();
    return {
      content: [{ type: "text", text: JSON.stringify(value) }],
      structuredContent: value,
    };
  } catch (error) {
    logMcpToolError(error);
    return toolFailure(error);
  }
}

function logMcpToolError(error: unknown): void {
  mcpToolLogger.error(scrubLoggedError(error));
}

function summarize(artifact: ArtifactDto): Record<string, unknown> {
  return {
    id: artifact.id,
    name: artifact.name,
    project_id: artifact.projectId,
    type: artifact.type,
    access: artifact.accessType,
    format: artifact.storedFormat === "markdown" || artifact.mimeType === "text/markdown" ? "markdown" : "html",
    viewer_url: artifact.viewerUrl,
  };
}

function shareSummary(share: ShareState): Record<string, unknown> {
  return {
    shared: share.shared,
    share_url: share.shareUrl,
    password_protected: share.passwordProtected,
  };
}

function uploadFile(format: ContentFormat, content: string): { originalname: string; buffer: Buffer } {
  return {
    originalname: format === "markdown" ? ".md" : ".html",
    buffer: Buffer.from(content, "utf8"),
  };
}

async function readContentBytes(opened: OpenedArtifactContent): Promise<Uint8Array> {
  if (opened.delivery === "converted-markdown" || opened.delivery === "rendered-html") {
    return opened.body;
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of opened.body) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function returnedFormat(opened: OpenedArtifactContent, requested: ContentFormat | undefined): ContentFormat {
  if (requested !== undefined) {
    return requested;
  }
  if (opened.delivery === "stored-markdown" || opened.delivery === "converted-markdown") {
    return "markdown";
  }
  return "html";
}
