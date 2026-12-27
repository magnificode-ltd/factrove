import { createRoot } from "react-dom/client";
import type { ArtifactDto, ContextEnvelope } from "@factrove/contracts";
import { Toaster } from "@/components/ui/sonner";
import { LibraryScreen } from "@/library/library-screen";
import "@/app/globals.css";

const token = "nEcalaC6IC5188JbNrVZf12Xs3g-L2vBkYgrYcKBdYPCc";

const context: ContextEnvelope = {
  user: { id: "local-user", name: "Local User" },
  organization: { id: "local-org", name: "Local Organization" }
};

const names = [
  "Quarterly launch review",
  "API migration notes",
  "Onboarding checklist",
  "Incident timeline",
  "Design critique",
  "Release checklist"
];

function artifact(index: number): ArtifactDto {
  const id = `123e4567-e89b-42d3-a456-42661417400${index + 1}`;
  const shared = index === 0 || index === names.length - 1;
  return {
    id,
    creatorUserId: context.user.id,
    organizationId: "local-org",
    projectId: null,
    accessType: "private",
    type: index === 2 ? "tech_spec" : "general",
    filename: `${id}.html`,
    name: names[index] ?? `Artifact ${index + 1}`,
    mimeType: "text/html",
    sizeBytes: 1800 + index * 240,
    createdAt: "2026-11-02T15:00:00.000Z",
    updatedAt: "2026-11-18T15:00:00.000Z",
    uploadedAt: "2026-11-18T15:00:00.000Z",
    viewerUrl: `http://127.0.0.1:3000/artifacts/${id}`,
    contentUrl: `http://127.0.0.1:3001/api/v1/artifacts/${id}/content`,
    shared,
    passwordProtected: false
  };
}

document.documentElement.style.setProperty("--font-inter", "Inter, ui-sans-serif, system-ui, sans-serif");
document.documentElement.style.setProperty("--font-jetbrains", "'JetBrains Mono', ui-monospace, monospace");
window.__FACTROVE_PUBLIC__ = { apiUrl: "http://127.0.0.1:3001" };

window.fetch = async (input) => {
  const url = String(input);
  const id = decodeURIComponent(url.split("/artifacts/")[1]?.split("/")[0] ?? "");
  if (url.includes("/share")) {
    return new Response(
      JSON.stringify({
        share: {
          shared: true,
          shareUrl: `http://127.0.0.1:3000/share/${id}/${token}`,
          passwordProtected: false
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), {
    status: 404,
    headers: { "content-type": "application/json" }
  });
};

const root = document.getElementById("root");
if (!root) {
  throw new Error("root is required");
}

createRoot(root).render(
  <>
    <LibraryScreen
      state={{
        status: "ready",
        view: "mine",
        context,
        items: names.map((_, index) => artifact(index))
      }}
    />
    <Toaster />
  </>
);
