"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ResetPasswordForm } from "@/components/reset-password-form";
import { safeNextPath } from "@/auth/return-path";
import { useSignInOptions } from "@/auth/sign-in-options-context";
import { PasswordSignInOff } from "@/components/password-sign-in-off";

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordRoute />
    </Suspense>
  );
}

function ResetPasswordRoute() {
  const params = useSearchParams();
  const next = safeNextPath(params.get("next"));
  const { options } = useSignInOptions();
  const errored = params.get("error") === "INVALID_TOKEN";
  const token = errored ? null : params.get("token");
  if (options?.password === false) {
    return <PasswordSignInOff next={next} />;
  }
  return <ResetPasswordForm token={token} next={next} />;
}
