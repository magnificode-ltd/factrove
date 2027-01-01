"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { ForgotPasswordForm } from "@/components/forgot-password-form";
import { safeNextPath } from "@/auth/return-path";
import { useSignInOptions } from "@/auth/sign-in-options-context";
import { PasswordSignInOff } from "@/components/password-sign-in-off";

export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ForgotPasswordRoute />
    </Suspense>
  );
}

function ForgotPasswordRoute() {
  const next = safeNextPath(useSearchParams().get("next"));
  const { options } = useSignInOptions();
  return options?.password === false ? <PasswordSignInOff next={next} /> : <ForgotPasswordForm next={next} />;
}
