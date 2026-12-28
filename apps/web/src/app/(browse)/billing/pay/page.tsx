"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FactroveApiError } from "@factrove/api-client";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { SecondaryPageShell, secondaryPageMainClassNoPadding } from "@/components/chrome";
import { billingEnabledForInstance } from "@/components/billing/availability";
import { writeSessionStorage } from "@/components/billing/browser-storage";
import { getEntitlementsForOrganization } from "@/components/billing/organization-entitlements";
import { NotFoundNotice } from "@/components/not-found-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

const PADDLE_SCRIPT_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";

interface PaddleEvent {
  name?: string;
}

interface PaddleGlobal {
  Environment?: {
    set(env: "sandbox" | "production"): void;
  };
  Initialize(options: {
    token: string;
    checkout?: {
      settings?: {
        successUrl?: string;
        allowLogout?: boolean;
      };
    };
    eventCallback?: (event: PaddleEvent) => void;
  }): void;
  Checkout?: {
    open(options: { transactionId: string }): void;
  };
}

type PageState =
  | { status: "loading" }
  | { status: "not-found" }
  | { status: "invalid-transaction"; message: string }
  | { status: "error"; message: string }
  | { status: "ready"; transactionId: string; recovery: boolean }
  | { status: "closed"; transactionId: string; recovery: boolean }
  | { status: "completed"; transactionId: string }
  | { status: "canceled" };

function getErrorMessage(error: unknown): string {
  if (error instanceof FactroveApiError) {
    return error.message || "Checkout could not be loaded. Please try again.";
  }

  if (error instanceof Error) {
    return error.message || "Checkout could not be loaded. Please try again.";
  }

  return "Checkout could not be loaded. Please try again.";
}

export default function BillingPayPage() {
  const [state, setState] = useState<PageState>({ status: "loading" });
  const initializedTokenRef = useRef<string | null>(null);
  const canceledRef = useRef<HTMLParagraphElement>(null);
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const cancelCheckout = useCallback(async (transactionId: string) => {
    setCanceling(true);
    setCancelError(null);
    try {
      await createWebClient().cancelCheckoutSession(transactionId);
      setState({ status: "canceled" });
    } catch (error) {
      if (error instanceof FactroveApiError) {
        if (error.status === 401) {
          window.location.assign(
            authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
          );
          return;
        }
      }
      // SUBSCRIPTION_EXISTS means it was paid: the server's message says so, and billing shows it.
      setCancelError(getErrorMessage(error));
    } finally {
      setCanceling(false);
    }
  }, []);

  const reopenCheckout = useCallback((transactionId: string) => {
    const paddle = (window as unknown as { Paddle?: PaddleGlobal }).Paddle;
    paddle?.Checkout?.open({ transactionId });
  }, []);

  useEffect(() => {
    if (state.status === "canceled") {
      canceledRef.current?.focus();
    }
  }, [state.status]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const rawValues = new URLSearchParams(window.location.search).getAll("_ptxn");
      const transactionId =
        rawValues.length === 1 ? rawValues[0] ?? "" : "";
      const hasValidTransactionId = /^txn_[a-z0-9]{26}$/.test(transactionId);

      try {
        const client = createWebClient();
        let entitlements;
        try {
          entitlements = await getEntitlementsForOrganization(client);
        } catch (error) {
          if (cancelled) {
            return;
          }

          if (error instanceof FactroveApiError && error.status === 401) {
            const enabled = await billingEnabledForInstance();

            if (cancelled) {
              return;
            }

            if (!enabled) {
              setState({ status: "not-found" });
              return;
            }

            if (!hasValidTransactionId) {
              setState({
                status: "invalid-transaction",
                message: "Missing or invalid checkout transaction.",
              });
              return;
            }

            window.location.assign(
              authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
            );
            return;
          }

          setState({ status: "not-found" });
          return;
        }

        if (cancelled) {
          return;
        }

        if (!entitlements) {
          window.location.assign("/onboarding");
          return;
        }

        if (entitlements.billing?.enabled !== true) {
          setState({ status: "not-found" });
          return;
        }

        if (!hasValidTransactionId) {
          setState({
            status: "invalid-transaction",
            message: "Missing or invalid checkout transaction.",
          });
          return;
        }

        let recovery = false;
        try {
          recovery =
            (await createWebClient().getPayTransaction(transactionId)).kind ===
            "recovery";
        } catch (error) {
          if (cancelled) {
            return;
          }

          if (error instanceof FactroveApiError) {
            if (error.status === 401) {
              window.location.assign(
                authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
              );
              return;
            }

            if (
              error.status === 403 &&
              error.code === "ORGANIZATION_SETUP_REQUIRED"
            ) {
              window.location.assign("/onboarding");
              return;
            }

            if (
              error.status === 404 ||
              (error.status === 403 && error.code === "FORBIDDEN")
            ) {
              setState({
                status: "invalid-transaction",
                message:
                  "This checkout is not available for your organization.",
              });
              return;
            }
          }

          setState({
            status: "error",
            message: getErrorMessage(error),
          });
          return;
        }

        const checkoutConfig = await createWebClient()
          .getCheckoutConfig()
          .catch((error: unknown) => {
            if (cancelled) {
              return null;
            }

            if (error instanceof FactroveApiError && error.status === 401) {
              window.location.assign(
                authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
              );
              return null;
            }

            setState({
              status: "error",
              message: getErrorMessage(error),
            });
            return null;
          });

        if (cancelled || checkoutConfig === null) {
          return;
        }

        const { environment, clientToken } = checkoutConfig;

        const initializeLoadedPaddle = () => {
          if (cancelled) {
            return;
          }

          const paddle = (window as unknown as { Paddle?: PaddleGlobal }).Paddle;

          if (!paddle) {
            setState({
              status: "error",
              message: "Checkout could not be loaded. Please try again.",
            });
            return;
          }

          const handleEvent = (event: PaddleEvent) => {
            switch (event.name) {
              case "checkout.completed":
                writeSessionStorage("factrove.checkout-return-transaction", transactionId);
                setState({ status: "completed", transactionId });
                break;
              case "checkout.closed":
                setState((current) =>
                  current.status === "completed" || current.status === "canceled"
                    ? current
                    : { status: "closed", transactionId, recovery },
                );
                break;
              case "checkout.error":
                setState({
                  status: "error",
                  message: "Checkout encountered an error. Please try again.",
                });
                break;
              default:
                break;
            }
          };

          try {
            if (environment === "sandbox") {
              paddle.Environment?.set("sandbox");
            }

            if (initializedTokenRef.current !== clientToken) {
              initializedTokenRef.current = clientToken;
              paddle.Initialize({
                token: clientToken,
                checkout: {
                  settings: {
                    successUrl: `${window.location.origin}/billing?checkout=completed&_ptxn=${encodeURIComponent(transactionId)}`,
                    allowLogout: false,
                  },
                },
                eventCallback: handleEvent,
              });
            }

            setState((current) => {
              if (
                current.status === "completed" ||
                current.status === "closed" ||
                current.status === "error"
              ) {
                return current;
              }
              return { status: "ready", transactionId, recovery };
            });
          } catch {
            setState({
              status: "error",
              message: "Checkout could not be loaded. Please try again.",
            });
          }
        };

        const handleScriptError = () => {
          if (cancelled) {
            return;
          }

          setState({
            status: "error",
            message: "Checkout could not be loaded. Please try again.",
          });
        };

        const paddle = (window as unknown as { Paddle?: PaddleGlobal }).Paddle;

        if (paddle) {
          initializeLoadedPaddle();
          return;
        }

        const existingScript = document.querySelector<HTMLScriptElement>(
          `script[src="${PADDLE_SCRIPT_URL}"]`,
        );

        if (existingScript) {
          existingScript.onload = initializeLoadedPaddle;
          existingScript.onerror = handleScriptError;
          return;
        }

        const script = document.createElement("script");
        script.src = PADDLE_SCRIPT_URL;
        script.async = true;
        script.onload = initializeLoadedPaddle;
        script.onerror = handleScriptError;
        document.head.appendChild(script);
      } catch (error) {
        if (cancelled) {
          return;
        }

        if (error instanceof FactroveApiError) {
          if (error.status === 401) {
            window.location.assign(
              authPageHref("login", `/billing/pay?_ptxn=${transactionId}`),
            );
            return;
          }

          if (
            error.status === 403 &&
            error.code === "ORGANIZATION_SETUP_REQUIRED"
          ) {
            window.location.assign("/onboarding");
            return;
          }
        }

        setState({
          status: "error",
          message: getErrorMessage(error),
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const headerBackLink =
    state.status === "loading"
      ? { href: "/", label: "Back to library" }
      : state.status === "ready" ||
          state.status === "closed" ||
          state.status === "invalid-transaction" ||
          state.status === "error"
        ? { href: "/billing", label: "Back to billing" }
        : null;
  const mainClassName =
    state.status === "not-found" ? secondaryPageMainClassNoPadding : undefined;

  return (
    <SecondaryPageShell back={headerBackLink} mainClassName={mainClassName}>
      {state.status === "loading" && (
        <Card className="mx-auto w-full max-w-xl py-6">
          <CardContent className="space-y-4 px-6">
            <Skeleton className="h-6 w-2/5" />
            <p className="text-sm leading-relaxed text-muted-foreground">
              Loading…
            </p>
          </CardContent>
        </Card>
      )}

      {state.status === "not-found" && (
        <NotFoundNotice
          heading="Page not found"
          body="This page is not available on this server."
          statusLine="page not found"
          action={{ href: "/", label: "Back to library" }}
        />
      )}

      {(state.status === "invalid-transaction" ||
        state.status === "error") && (
        <Card className="mx-auto w-full max-w-xl py-6">
          <CardContent className="space-y-4 px-6">
            <h1 className="text-lg font-semibold text-foreground">
              Checkout unavailable
            </h1>
            <Alert variant="destructive">
              <AlertDescription>{state.message}</AlertDescription>
            </Alert>
          </CardContent>
        </Card>
      )}

      {(state.status === "ready" || state.status === "closed") && (
        <Card className="mx-auto w-full max-w-xl py-6">
          <CardContent className="space-y-4 px-6">
            <h1 className="text-lg font-semibold text-foreground">
              {state.status === "ready"
                ? "Checkout is open"
                : "Checkout closed"}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {state.status === "ready"
                ? state.recovery
                  ? "Update your payment method in the checkout window."
                  : "Complete your purchase in the checkout window."
                : state.recovery
                  ? "Reopen the checkout to finish updating your payment method."
                  : "Reopen the checkout to finish your purchase."}
            </p>
            {state.status === "closed" && cancelError !== null && (
              <Alert variant="destructive">
                <AlertDescription>{cancelError}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                disabled={canceling}
                onClick={() => reopenCheckout(state.transactionId)}
              >
                Reopen checkout
              </Button>
              {state.status === "closed" && !state.recovery && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={canceling}
                  onClick={() => void cancelCheckout(state.transactionId)}
                >
                  Cancel checkout
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {state.status === "canceled" && (
        <Card className="mx-auto w-full max-w-xl py-6">
          <CardContent className="space-y-4 px-6">
            <h1 className="text-lg font-semibold text-foreground">
              No open checkout
            </h1>
            <p
              ref={canceledRef}
              tabIndex={-1}
              role="status"
              className="text-sm leading-relaxed text-muted-foreground outline-none"
            >
              Your organization has no open checkout now. Check billing for your current plan.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild variant="default">
                <a href="/billing">Return to billing</a>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {state.status === "completed" && (
        <Card className="mx-auto w-full max-w-xl py-6">
          <CardContent className="space-y-4 px-6">
            <h1 className="text-lg font-semibold text-foreground">
              Payment completed
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Your subscription will update shortly.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button asChild variant="default">
                <a href={`/billing?checkout=completed&_ptxn=${encodeURIComponent(state.transactionId)}`}>Return to billing</a>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </SecondaryPageShell>
  );
}
