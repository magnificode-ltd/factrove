"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { RefreshLink } from "@/components/refresh-link";
import type { LibraryView } from "@/library/load-library";

const SharedSwitchContext = createContext<{ on: boolean; setOn: (on: boolean) => void }>({
  on: false,
  setOn: () => undefined
});

export function libraryHref(view: LibraryView, showShared: boolean): string {
  if (view === "org") return "/?view=org";
  return showShared ? "/?shared=1" : "/";
}

/** Holds the "shared with the organization" switch, so the list and Refresh agree on it. */
export function SharedSwitchProvider({ initial, children }: { initial: boolean; children: ReactNode }) {
  const [on, setOnState] = useState(initial);

  function setOn(next: boolean) {
    setOnState(next);
    // A reload keeps the choice. Next.js adds its own history state to a null one and follows the new URL.
    window.history.replaceState(null, "", libraryHref("mine", next));
  }

  return <SharedSwitchContext.Provider value={{ on, setOn }}>{children}</SharedSwitchContext.Provider>;
}

export function useSharedSwitch() {
  return useContext(SharedSwitchContext);
}

export function LibraryRefreshLink({ view }: { view: LibraryView }) {
  const { on } = useSharedSwitch();
  return <RefreshLink href={libraryHref(view, on)} />;
}
