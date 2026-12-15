"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { isSameOriginPath, type EntitlementsResponse } from "@factrove/contracts";
import { createWebClient } from "@/api/client";

type Banner = NonNullable<EntitlementsResponse["banner"]>;

export function OrganizationBanner() {
  const [banner, setBanner] = useState<Banner | null>(null);

  useEffect(() => {
    let cancelled = false;
    void createWebClient()
      .getEntitlements()
      .then((entitlements) => {
        if (cancelled) {
          return;
        }
        setBanner(entitlements.banner ?? null);
      })
      .catch(() => {
        // Signed out, suspended, or an unexpected failure: render nothing.
      });
    return () => {
      cancelled = true;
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
        {href ? (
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
