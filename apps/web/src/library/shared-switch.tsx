"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { RefreshLink } from "@/components/refresh-link";
import type { LibraryView } from "@/library/load-library";
import type { LibraryProjectFilter } from "@/library/project-filter";

const SharedSwitchContext = createContext<{
  on: boolean;
  setOn: (on: boolean) => void;
  filter: LibraryProjectFilter;
}>({
  on: false,
  setOn: () => undefined,
  filter: "all"
});

export function libraryHref(
  view: LibraryView,
  showShared: boolean,
  filter: LibraryProjectFilter = "all"
): string {
  const params = new URLSearchParams();
  if (view === "org") {
    params.set("view", "org");
  } else if (showShared) {
    params.set("shared", "1");
  }
  if (filter !== "all") params.set("project", filter);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/** Holds the "shared with the organization" switch, so the list and Refresh agree on it. */
export function SharedSwitchProvider({
  initial,
  filter = "all",
  children
}: {
  initial: boolean;
  filter?: LibraryProjectFilter;
  children: ReactNode;
}) {
  const [on, setOnState] = useState(initial);

  function setOn(next: boolean) {
    setOnState(next);
    // A reload keeps the choice. Next.js adds its own history state to a null one and follows the new URL.
    window.history.replaceState(null, "", libraryHref("mine", next, filter));
  }

  return <SharedSwitchContext.Provider value={{ on, setOn, filter }}>{children}</SharedSwitchContext.Provider>;
}

export function useSharedSwitch() {
  return useContext(SharedSwitchContext);
}

export function LibraryRefreshLink({ view }: { view: LibraryView }) {
  const { on, filter } = useSharedSwitch();
  return <RefreshLink href={libraryHref(view, on, filter)} />;
}
