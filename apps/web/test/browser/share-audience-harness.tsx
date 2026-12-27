import { createRoot } from "react-dom/client";
import type { ArtifactDto, ContextEnvelope, ShareState } from "@factrove/contracts";
import { ArtifactCard } from "@/components/artifact-card";
import { Toaster } from "@/components/ui/sonner";
import { ViewerScreen } from "@/viewer/viewer-screen";
import "@/app/globals.css";

// ?view=viewer shows the viewer. Otherwise the page is two library rows.
const viewer = new URLSearchParams(window.location.search).get("view") === "viewer";
const organization: ContextEnvelope["organization"] = { id: "local-org", name: "Local Organization" };
const token = "nEcalaC6IC5188JbNrVZf12Xs3g-L2vBkYgrYcKBdYP";
const closed: ShareState = { shared: false, shareUrl: null, passwordProtected: false };

declare global {
  interface Window {
    __shareWrites?: string[];
  }
}
window.__shareWrites = [];

document.documentElement.style.setProperty("--font-inter", "Inter, ui-sans-serif, system-ui, sans-serif");
document.documentElement.style.setProperty("--font-jetbrains", "'JetBrains Mono', ui-monospace, monospace");

function artifact(index: number, accessType: ArtifactDto["accessType"], name: string): ArtifactDto {
  const id = `123e4567-e89b-42d3-a456-42661417402${index}`;
  return {
    id,
    creatorUserId: "local-user",
    organizationId: "local-org",
    projectId: null,
    accessType,
    type: "general",
    filename: `${id}.html`,
    name,
    mimeType: "text/html",
    sizeBytes: 1800,
    createdAt: "2026-10-22T12:00:00.000Z",
    updatedAt: "2026-10-22T12:00:00.000Z",
    uploadedAt: "2026-10-22T12:00:00.000Z",
    viewerUrl: `http://localhost:3000/artifacts/${id}`,
    contentUrl: new URL("./hello.html", window.location.href).href,
    shared: false,
    passwordProtected: false
  };
}

const shares = new Map<string, ShareState>();
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input);
  if (init?.method === "PATCH") {
    const changed = url.split("/").pop() ?? "";
    const { accessType } = JSON.parse(String(init.body)) as { accessType: ArtifactDto["accessType"] };
    const current = artifact(Number(changed.at(-1)), accessType, "API migration notes");
    const share = shares.get(current.id) ?? closed;
    const body = { artifact: { ...current, shared: share.shared, passwordProtected: share.passwordProtected } };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }
  const id = url.match(/\/artifacts\/([^/]+)\/share$/)?.[1];
  if (!id) {
    return realFetch(input, init);
  }
  const method = init?.method ?? "GET";
  if (method !== "GET") {
    window.__shareWrites?.push(method);
    shares.set(
      id,
      method === "POST"
        ? {
            shared: true,
            shareUrl: `http://localhost:3000/share/${id}/${token}`,
            passwordProtected: typeof init?.body === "string"
          }
        : closed
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  return new Response(JSON.stringify({ share: shares.get(id) ?? closed }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
};

const root = document.getElementById("root");
if (!root) {
  throw new Error("root is required");
}

const now = Date.parse("2026-10-22T12:02:00.000Z");

createRoot(root).render(
  <>
    {viewer ? (
      <ViewerScreen
        state={{ status: "ready", artifact: artifact(0, "private", "Launch notes"), share: closed, organization, owner: true }}
      />
    ) : (
      <main className="min-h-dvh bg-cloud px-4 py-8">
        <ul className="mx-auto grid max-w-5xl list-none gap-3 p-0">
          <ArtifactCard artifact={artifact(1, "private", "Quarterly launch review")} now={now} canShare organization={organization} />
          <ArtifactCard artifact={artifact(2, "org_shared", "API migration notes")} now={now} canShare organization={organization} />
        </ul>
      </main>
    )}
    <Toaster />
  </>
);
