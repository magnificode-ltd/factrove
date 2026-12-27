"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { isSameOriginPath, type EntitlementsResponse } from "@factrove/contracts";
import { createWebClient } from "@/api/client";

type Banner = NonNullable<EntitlementsResponse["banner"]>;

export function OrganizationBanner() {
  const [banner, setBanner] = useState<Banner | null>(null);
  const pathname = usePathname();
  const latestRequest = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const request = ++latestRequest.current;
      try {
        const client = createWebClient();
        const context = await client.getContext();
        if (!context.organization) {
          if (!cancelled && request === latestRequest.current) setBanner(null);
          return;
        }
        const entitlements = await client.getEntitlements();
        if (!cancelled && request === latestRequest.current) setBanner(entitlements.banner ?? null);
      } catch {
        // Keep the last known banner and retry transient failures.
        if (!cancelled) window.setTimeout(() => { if (!cancelled) void refresh(); }, 5000);
      }
    };
    void refresh();
    window.addEventListener("factrove:entitlements-refresh", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("factrove:entitlements-refresh", refresh);
    };
  }, []);

  if (!banner) {
    return null;
  }

  const href = banner.href && isSameOriginPath(banner.href) ? banner.href : null;

  return (
    <div role="region" aria-label="Organization notice" className="border-b border-border bg-white">
      <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 sm:px-8">
        <p className="min-w-0 flex-1 text-sm leading-relaxed text-ink">{banner.text}</p>
        {href && href !== pathname ? (
          <Link
            href={href}
            className="font-semibold text-ink underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-peri-d"
          >
            View details
          </Link>
        ) : null}
      </div>
    </div>
  );
}
