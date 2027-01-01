"use client";

import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { DEFAULT_DOCS_BASE_URL } from "@/public-config";

const DocsUrlContext = createContext(DEFAULT_DOCS_BASE_URL);

export function DocsUrlProvider({ url, children }: { url: string; children: ReactNode }) {
  return <DocsUrlContext.Provider value={url}>{children}</DocsUrlContext.Provider>;
}

export function DocsLink({ className, path = "", children = "Docs", ...props }: ComponentProps<"a"> & { path?: `/${string}` | "" }) {
  const url = useContext(DocsUrlContext);
  return (
    <a {...props} href={`${url}${path}`} className={className} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}
