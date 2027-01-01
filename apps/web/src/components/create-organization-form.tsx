"use client";

import { useState, type FormEvent } from "react";
import { createWebClient } from "@/api/client";
import { FactroveApiError } from "@factrove/api-client";
import { ORGANIZATION_NAME_MESSAGE } from "@factrove/contracts";
import { AuthField } from "@/components/auth-field";
import { SignOutButton } from "@/components/sign-out-button";
import { Button } from "@/components/ui/button";
import { parseAuthError, type AuthFieldErrors, type ParsedAuthError } from "@/auth/form-errors";

export function CreateOrganizationForm() {
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthFieldErrors>({});
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "");
    setError(null);
    setFieldErrors({});
    if (name.trim().length === 0) {
      setFieldErrors({ name: ORGANIZATION_NAME_MESSAGE });
      return;
    }
    setPending(true);
    try {
      await createWebClient().createOrganization(name);
      window.location.assign("/");
    } catch (caught) {
      // Another person created the organization first, or this account already joined it.
      // The next page says what to do.
      if (caught instanceof FactroveApiError && caught.code === "ORGANIZATION_EXISTS") {
        window.location.assign("/");
        return;
      }
      if (caught instanceof FactroveApiError && caught.code === "ORGANIZATION_CREATION_CLOSED") {
        window.location.assign("/onboarding");
        return;
      }
      setPending(false);
      const failure = organizationFailure(caught);
      setFieldErrors(failure.fields);
      setError(failure.form);
    }
  }

  return (
    <form className="grid gap-5" onSubmit={onSubmit} noValidate>
      <AuthField
        id="organization-name"
        name="name"
        label="Organization name"
        autoComplete="organization"
        required
        error={fieldErrors.name}
      />
      {error ? (
        <p role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
      <Button className="h-11" type="submit" disabled={pending}>
        Create organization
      </Button>
      <div className="flex justify-end">
        <SignOutButton />
      </div>
    </form>
  );
}

function organizationFailure(caught: unknown): ParsedAuthError {
  if (caught instanceof FactroveApiError) {
    const parsed = parseAuthError(caught, { fields: ["name"] });
    if (parsed.fields.name) {
      return parsed;
    }
    if (caught.message === ORGANIZATION_NAME_MESSAGE) {
      return { fields: { name: caught.message }, form: null };
    }
    return { fields: {}, form: parsed.form ?? caught.message ?? "The organization could not be created." };
  }
  return { fields: {}, form: "The organization could not be created." };
}
