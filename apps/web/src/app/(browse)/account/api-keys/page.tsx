"use client";

import { useEffect, useState, type FormEvent } from "react";
import { FactroveApiError } from "@factrove/api-client";
import {
  API_KEY_EXPIRES_IN_30_DAYS,
  API_KEY_EXPIRES_IN_365_DAYS,
  API_KEY_EXPIRES_IN_90_DAYS,
  apiKeyDefaultExpiresIn,
  type ApiKeyMaxExpiresIn,
} from "@factrove/contracts";
import { toast } from "sonner";
import { ApiKeyLimitControl } from "@/components/api-key-limit";
import { SecondaryPageShell, secondaryPageMainClassWide } from "@/components/chrome";
import { AuthField } from "@/components/auth-field";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { authClient } from "@/auth/client";
import { createWebClient } from "@/api/client";
import { suspendedRedirectPath } from "@/organization/access";
import { authPageHref } from "@/auth/return-path";

const loginHref = authPageHref("login", "/account/api-keys");

function organizationSetupRequired(error: { status?: number; code?: string; message?: string } | null | undefined): boolean {
  if (!error || error.status !== 403) {
    return false;
  }
  return error.code === "ORGANIZATION_SETUP_REQUIRED" || error.message === "Create an organization to continue.";
}

async function suspendedPath(error: { status?: number; code?: string } | null | undefined): Promise<string | null> {
  if (!error || error.status !== 403 || error.code !== "ACCESS_SUSPENDED") {
    return null;
  }
  return suspendedRedirectPath(createWebClient(), window.location.pathname);
}

type ListedKey = {
  id: string;
  name: string | null;
  start: string | null;
  expiresAt?: string | null;
};

const expiryChoices = [
  { seconds: API_KEY_EXPIRES_IN_30_DAYS, value: String(API_KEY_EXPIRES_IN_30_DAYS), label: "30 days" },
  { seconds: API_KEY_EXPIRES_IN_90_DAYS, value: String(API_KEY_EXPIRES_IN_90_DAYS), label: "90 days" },
  { seconds: API_KEY_EXPIRES_IN_365_DAYS, value: String(API_KEY_EXPIRES_IN_365_DAYS), label: "365 days" },
  { seconds: null, value: "none", label: "No expiry" },
] as const;

function choicesWithin(limit: ApiKeyMaxExpiresIn) {
  return expiryChoices.filter((choice) => limit === null || (choice.seconds !== null && choice.seconds <= limit));
}

function lifetimeText(limit: ApiKeyMaxExpiresIn): string {
  if (limit === null) {
    return "A new key expires in 90 days unless you choose 30 days, 365 days, or no expiry.";
  }
  const days = limit / 86_400;
  const start = `This organization limits API keys to ${days} days.`;
  if (limit === API_KEY_EXPIRES_IN_30_DAYS) {
    return `${start} A new key expires in 30 days.`;
  }
  const others = limit === API_KEY_EXPIRES_IN_365_DAYS ? "30 days or 365 days" : "30 days";
  return `${start} A new key expires in 90 days unless you choose ${others}.`;
}

function expiryText(value: string | null | undefined): string {
  if (!value) {
    return "No expiry";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "No expiry";
  }
  const formatted = new Intl.DateTimeFormat("en", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
  return `Expires ${formatted}`;
}

export default function ApiKeysPage() {
  const [items, setItems] = useState<ListedKey[]>([]);
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // undefined until the setting has been read.
  const [limit, setLimit] = useState<ApiKeyMaxExpiresIn | undefined>(undefined);
  const [limitSettled, setLimitSettled] = useState(false);
  const [owner, setOwner] = useState(false);
  const shownLimit = limit ?? null;

  // The server enforces the limit. This only shapes the form.
  async function refreshLimit() {
    try {
      const client = createWebClient();
      const settings = await client.getOrganizationSettings();
      setLimit(settings.apiKeyMaxExpiresIn);
      const members = await client.listOrganizationMembers({ limit: 1 });
      setOwner(members.caller.role === "owner");
    } catch (caught) {
      // The key list handles sign-in and setup. A suspended organization can still revoke keys.
      const expected = caught instanceof FactroveApiError
        && (caught.status === 401 || caught.status === 403 || caught.status === 409);
      if (!expected) {
        setError("The API key limit could not be loaded.");
      }
    } finally {
      setLimitSettled(true);
    }
  }

  async function refresh() {
    const result = await authClient.apiKey.list();
    if (result.error) {
      if (result.error.status === 401) {
        window.location.assign(loginHref);
        return;
      }
      if (organizationSetupRequired(result.error)) {
        window.location.assign("/onboarding");
        return;
      }
      const suspended = await suspendedPath(result.error);
      if (suspended) {
        window.location.assign(suspended);
        return;
      }
      setError(result.error.message ?? "API keys could not be loaded.");
      setLoaded(true);
      return;
    }
    setItems(result.data?.apiKeys ?? []);
    setError(null);
    setLoaded(true);
  }

  useEffect(() => {
    void refresh().then(refreshLimit);
  }, []);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const name = String(formData.get("name") ?? "").trim();
    const expiry = String(formData.get("expiresIn") ?? String(apiKeyDefaultExpiresIn(shownLimit)));
    const expiresIn = expiry === "none" ? null : Number(expiry);
    setPending(true);
    setError(null);
    const result = await authClient.apiKey.create({ name, expiresIn });
    setPending(false);
    if (result.error || !result.data?.key) {
      if (result.error?.status === 401) {
        window.location.assign(loginHref);
        return;
      }
      if (organizationSetupRequired(result.error)) {
        window.location.assign("/onboarding");
        return;
      }
      const suspended = await suspendedPath(result.error);
      if (suspended) {
        window.location.assign(suspended);
        return;
      }
      // An owner may have changed the limit since the page loaded.
      await refreshLimit();
      setError(result.error?.message ?? "The API key could not be created.");
      return;
    }
    setSecret(result.data.key);
    form.reset();
    toast.success("API key created", { description: "Copy it now. It will not be shown again." });
    await refresh();
  }

  async function onRevoke(id: string) {
    setError(null);
    const result = await authClient.apiKey.delete({ keyId: id });
    if (result.error) {
      if (result.error.status === 401) {
        window.location.assign(loginHref);
        return;
      }
      if (organizationSetupRequired(result.error)) {
        window.location.assign("/onboarding");
        return;
      }
      const suspended = await suspendedPath(result.error);
      if (suspended) {
        window.location.assign(suspended);
        return;
      }
      setError(result.error.message ?? "The API key could not be revoked.");
      return;
    }
    setSecret(null);
    toast.success("API key revoked");
    await refresh();
  }

  return (
    <SecondaryPageShell
      back={{ href: "/", label: "Back to library" }}
      mainClassName={secondaryPageMainClassWide}
    >
      <p className="text-sm font-semibold tracking-[0.16em] text-peri-d uppercase">Account</p>
      <h1 className="ft-title mt-2 text-4xl sm:text-5xl">API keys</h1>
      <p className="mt-3 max-w-2xl text-base leading-relaxed text-muted-foreground">
        API keys belong to this organization. Any member can create, see, and revoke them.
        A new key is shown once. Factrove stores only a hash of the key.
        {" "}{lifetimeText(shownLimit)}
        {" "}A key that already exists keeps its expiry unless an owner sets a shorter limit.
        This upgrade removed keys created before they belonged to an organization. Create them again here.
      </p>
      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="grid gap-4">
          <Card className="bg-white">
            <CardContent>
              <form className="grid gap-5" onSubmit={onCreate}>
                <AuthField id="key-name" name="name" label="Key name" autoComplete="off" required maxLength={32} />
                <div className="grid gap-2">
                  <Label htmlFor="key-expiry">Expires</Label>
                  <select
                    // A new limit starts the field at a default that it allows.
                    key={shownLimit ?? "none"}
                    id="key-expiry"
                    name="expiresIn"
                    defaultValue={String(apiKeyDefaultExpiresIn(shownLimit))}
                    className="h-11 rounded-lg border border-input bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-peri-d"
                  >
                    {choicesWithin(shownLimit).map((choice) => (
                      <option key={choice.value} value={choice.value}>{choice.label}</option>
                    ))}
                  </select>
                </div>
                <Button className="h-11" type="submit" disabled={pending || !limitSettled}>
                  Create API key
                </Button>
              </form>
            </CardContent>
          </Card>
          {owner && limit !== undefined ? (
            <ApiKeyLimitControl
              limit={limit}
              onSaved={async (saved) => {
                setLimit(saved);
                await refresh();
              }}
            />
          ) : null}
        </div>
        <div className="grid gap-4">
          {secret ? (
            <div role="status" className="rounded-[14px] border border-line bg-lilac p-5">
              <p className="text-sm font-medium">Copy this key now. It will not be shown again.</p>
              <code className="mt-3 block font-mono text-sm break-all" data-testid="api-key-secret">
                {secret}
              </code>
              <div className="mt-4">
                <CopyButton value={secret} />
              </div>
            </div>
          ) : null}
          {error ? (
            <Alert variant="destructive" className="bg-white">
              <AlertDescription className="text-base text-destructive">{error}</AlertDescription>
            </Alert>
          ) : null}
          {!loaded ? (
            <div className="grid gap-3" aria-hidden="true">
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
            </div>
          ) : null}
          {loaded && items.length === 0 ? (
            <p role="status" className="rounded-2xl bg-white px-5 py-4 text-base shadow-sm ring-1 ring-foreground/10">
              No active API keys.
            </p>
          ) : null}
          {items.length > 0 ? (
            <ul className="grid list-none gap-3 p-0">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm ring-1 ring-foreground/10"
                >
                  <span className="font-medium">
                    {item.name ?? "API key"} · <span className="font-mono text-sm">{item.start ?? ""}</span>
                    <span className="mt-1 block text-sm font-normal text-muted-foreground">{expiryText(item.expiresAt)}</span>
                  </span>
                  <Button variant="destructive" type="button" className="h-10" onClick={() => void onRevoke(item.id)}>
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </SecondaryPageShell>
  );
}
