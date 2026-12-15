import type { ReactNode } from "react";
import { VerifyEmailNotice } from "@/components/verify-email-notice";
import { OrganizationBanner } from "@/components/organization-banner";

export default function BrowseLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <VerifyEmailNotice />
      <OrganizationBanner />
      {children}
    </>
  );
}
