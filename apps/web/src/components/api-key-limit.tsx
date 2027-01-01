"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { FactroveApiError } from "@factrove/api-client";
import {
  apiKeyMaxExpiresInSchema,
  type ApiKeyMaxExpiresIn,
  type OrganizationSettingsPreview,
} from "@factrove/contracts";
import { toast } from "sonner";
import { createWebClient } from "@/api/client";
import { ConfirmDialog, focusEnabled } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";

const DAY_SECONDS = 86_400;

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en", { day: "numeric", month: "short", year: "numeric" }).format(new Date(value));
}

function message(caught: unknown, fallback: string): string {
  return caught instanceof FactroveApiError ? caught.message : fallback;
}

function keyCount(count: number): string {
  return `${count} ${count === 1 ? "key" : "keys"}`;
}

/** The owner's control for the longest lifetime of the organization's API keys. */
export function ApiKeyLimitControl({
  limit,
  onSaved,
}: {
  limit: ApiKeyMaxExpiresIn;
  onSaved: (limit: ApiKeyMaxExpiresIn) => Promise<void>;
}) {
  const [choice, setChoice] = useState(limit === null ? "none" : String(limit));
  const [preview, setPreview] = useState<OrganizationSettingsPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);

  // The page reads the limit again when a create is refused.
  useEffect(() => {
    setChoice(limit === null ? "none" : String(limit));
  }, [limit]);

  const selected = apiKeyMaxExpiresInSchema.parse(choice === "none" ? null : Number(choice));

  async function save(next: ApiKeyMaxExpiresIn) {
    const result = await createWebClient().updateOrganizationSettings({ apiKeyMaxExpiresIn: next });
    setPreview(null);
    toast.success(next === null ? "API key limit removed" : "API key limit saved", {
      description: result.shortenedApiKeys > 0 ? `Shortened ${keyCount(result.shortenedApiKeys)}.` : undefined,
    });
    await onSaved(result.settings.apiKeyMaxExpiresIn);
  }

  // A limit is previewed first. Removing it changes no key.
  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || selected === limit) {
      return;
    }
    setPending(true);
    setError(null);
    setDialogError(null);
    try {
      if (selected === null) {
        await save(null);
      } else {
        setPreview(await createWebClient().previewOrganizationSettings({ apiKeyMaxExpiresIn: selected }));
      }
    } catch (caught) {
      setError(message(caught, "The API key limit could not be saved."));
    }
    setPending(false);
  }

  async function onConfirm() {
    if (pending || !preview) {
      return;
    }
    setPending(true);
    setDialogError(null);
    try {
      await save(preview.apiKeyMaxExpiresIn);
    } catch (caught) {
      setDialogError(message(caught, "The API key limit could not be saved."));
    }
    setPending(false);
  }

  const days = preview ? preview.apiKeyMaxExpiresIn / DAY_SECONDS : 0;

  return (
    <Card className="bg-white">
      <CardContent>
        <form className="grid gap-4" aria-label="Maximum key lifetime" onSubmit={onSubmit}>
          <div className="grid gap-2">
            <Label htmlFor="key-limit">Maximum key lifetime</Label>
            <select
              ref={selectRef}
              id="key-limit"
              name="apiKeyMaxExpiresIn"
              value={choice}
              onChange={(event) => setChoice(event.target.value)}
              className="h-11 rounded-lg border border-input bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d"
            >
              <option value="none">No limit</option>
              <option value={String(30 * DAY_SECONDS)}>30 days</option>
              <option value={String(90 * DAY_SECONDS)}>90 days</option>
              <option value={String(365 * DAY_SECONDS)}>365 days</option>
            </select>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Applies to everyone in this organization, including keys that already exist.
            </p>
          </div>
          <Button className="h-11" type="submit" variant="outline" disabled={pending || selected === limit}>
            Save limit
          </Button>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </form>
        {preview ? (
          <ConfirmDialog
            id="api-key-limit-dialog"
            testId="api-key-limit-dialog"
            title={`Limit API keys to ${days} days?`}
            description={
              preview.count === 0
                ? "No existing keys will be shortened. New keys cannot last longer than this."
                : `${keyCount(preview.count)} will be shortened to expire on ${formatDate(preview.expiresAt)}. Shortening is permanent. Turning the limit off does not restore the old dates.`
            }
            error={dialogError}
            confirmChildren={preview.count === 0 ? "Save limit" : `Save and shorten ${keyCount(preview.count)}`}
            pending={pending}
            pendingBlocksCancel
            scrollable
            onCancel={() => setPreview(null)}
            onConfirm={() => void onConfirm()}
            onClosed={() => focusEnabled(selectRef.current)}
            dialogRef={dialogRef}
            cancelRef={cancelRef}
            confirmRef={confirmRef}
          >
            {preview.count > 0 ? (
              <ul className="mt-3 grid list-none gap-2 p-0">
                {preview.apiKeys.map((key) => (
                  <li key={key.id} className="rounded-lg bg-lilac px-3 py-2 text-sm break-words">
                    <span className="font-medium">{key.name}</span>
                    <span className="block text-muted-foreground">Created by {key.creatorName}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </ConfirmDialog>
        ) : null}
      </CardContent>
    </Card>
  );
}
