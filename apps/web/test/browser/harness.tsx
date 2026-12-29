import { createRoot } from "react-dom/client";
import type { ArtifactDto, PublicArtifact } from "@factrove/contracts";
import { PublicShareScreen } from "@/share/public-share-screen";
import { ViewerScreen } from "@/viewer/viewer-screen";

const params = new URLSearchParams(window.location.search);
const contentUrl = params.get("contentUrl");
if (!contentUrl) {
  throw new Error("contentUrl is required");
}
const markdown = params.get("storedFormat") === "markdown";

const artifact: ArtifactDto = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  creatorUserId: "local-user",
  organizationId: "local-org",
  projectId: null,
  accessType: "private",
  type: "general",
  filename: markdown
    ? "123e4567-e89b-42d3-a456-426614174000.md"
    : "123e4567-e89b-42d3-a456-426614174000.html",
  name: null,
  mimeType: markdown ? "text/markdown" : "text/html",
  storedFormat: markdown ? "markdown" : "html",
  sizeBytes: 42,
  createdAt: "2026-10-11T10:00:00.000Z",
  updatedAt: "2026-10-11T10:00:00.000Z",
  uploadedAt: "2026-10-11T10:00:00.000Z",
  viewerUrl: "http://localhost:3000/artifacts/123e4567-e89b-42d3-a456-426614174000",
  contentUrl,
  shared: false,
  passwordProtected: false
};

const root = document.getElementById("root");
if (!root) {
  throw new Error("root is required");
}

if (params.get("surface") === "share") {
  const shared: PublicArtifact = {
    id: artifact.id,
    filename: artifact.filename,
    name: artifact.name,
    mimeType: artifact.mimeType,
    storedFormat: artifact.storedFormat,
    sizeBytes: artifact.sizeBytes,
    uploadedAt: artifact.uploadedAt,
    contentUrl: artifact.contentUrl,
    passwordProtected: false
  };
  createRoot(root).render(<PublicShareScreen state={{ status: "ready", artifact: shared }} />);
} else {
  createRoot(root).render(<ViewerScreen state={{ status: "ready", artifact }} />);
}
