"use client";

import { useEffect, useRef, useState } from "react";
import { FactroveApiError } from "@factrove/api-client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { isSameOriginPath, type EntitlementsResponse } from "@factrove/contracts";
import { createWebClient } from "@/api/client";

type Banner = NonNullable<EntitlementsResponse["banner"]>;

export function OrganizationBanner() {
  const [banner, setBanner] = useState<Banner | null>(null);
  const pathname = usePathname();
  const latestRequest = useRef(0);
  const retryTimer = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
      const request = ++latestRequest.current;
      try {
        const client = createWebClient();
        try {
          const context = await client.getContext();
          if (!context.organization) {
            if (!cancelled && request === latestRequest.current) setBanner(null);
            return;
          }
        } catch (error) {
          if (error instanceof FactroveApiError && error.status !== null && [401, 403].includes(error.status)) {
            if (error.status === 401) {
              if (!cancelled && request === latestRequest.current) setBanner(null);
              return;
            }
            // Suspended organizations may still read entitlements; use that
            // permitted response to clear or update an old banner.
          } else {
            throw error;
          }
        }
        const entitlements = await client.getEntitlements();
        if (!cancelled && request === latestRequest.current) setBanner(entitlements.banner ?? null);
      } catch (error) {
        if (error instanceof FactroveApiError && error.status !== null && [401, 403].includes(error.status)) {
          if (!cancelled && request === latestRequest.current) setBanner(null);
          return;
        }
        if (!cancelled && retryTimer.current === null) {
          retryTimer.current = window.setTimeout(() => {
            retryTimer.current = null;
            if (!cancelled) void refresh();
          }, 5000);
        }
      }
    };
    void refresh();
    window.addEventListener("factrove:entitlements-refresh", refresh);
    return () => {
      cancelled = true;
      if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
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
