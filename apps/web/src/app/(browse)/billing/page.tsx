"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";
import { FactroveApiError } from "@factrove/api-client";
import type {
  BillingInterval,
  BillingSubscription,
  EntitlementsResponse,
  OfferedPlan,
} from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import { billingEnabledForInstance } from "@/components/billing/availability";
import {
  readSessionStorage,
  removeSessionStorage,
  writeSessionStorage,
} from "@/components/billing/browser-storage";
import { BillingChangeDialog } from "@/components/billing/billing-change-dialog";
import {
  checkoutPollDue,
  checkoutReturnConfirmed,
  focusAfterCheckoutNoticeDismissal,
  trialCheckoutDaysRemaining,
  trialCheckoutNoticeDescription,
} from "@/components/billing/checkout-notice";
import { displayedExtraSeats } from "@/components/billing/plan-card";
import { getEntitlementsWithOrganization } from "@/components/billing/organization-entitlements";
import {
  formatDateUtc,
  formatIntervalAdjective,
  formatMoney,
  formatPlanName,
  formatSubscriptionStatus,
  isSafeHttpUrl,
} from "@/components/billing/format";
import { ConfirmDialog, focusEnabled } from "@/components/confirm-dialog";
import { SecondaryPageShell, secondaryPageMainClassNoPadding } from "@/components/chrome";
import { NotFoundNotice } from "@/components/not-found-notice";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";

type ChangeDialogTarget = {
  initialPlan?: string;
  initialInterval?: BillingInterval;
  opener: HTMLElement | null;
};

type TrialCheckoutDialogTarget = {
  plan: OfferedPlan;
  extraSeats: number;
};

type TrialCheckoutPendingAction = TrialCheckoutDialogTarget & {
  opener: HTMLElement;
};

type BillingLoadResult = {
  entitlements: EntitlementsResponse;
  subscription: BillingSubscription | null;
};

const checkoutTransactionStorageKey = "factrove.checkout-return-transaction";
const checkoutRejectedStoragePrefix = "factrove.checkout-return-rejected";
const checkoutRejectedStorageKey = (organizationId: string, transactionId: string) =>
  `${checkoutRejectedStoragePrefix}:${encodeURIComponent(organizationId)}:${encodeURIComponent(transactionId)}`;

function persistCheckoutRejection(
  organizationId: string | null,
  transactionId: string | null,
  subscriptionResponse: BillingSubscription | null,
): boolean {
  if (organizationId === null || transactionId === null) return false;
  const transactionKey = checkoutRejectedStorageKey(organizationId, transactionId);
  const blocksPendingReturn =
    subscriptionResponse?.source === "provider" && subscriptionResponse.status !== "canceled";
  const pendingReturnKey = checkoutRejectedStorageKey(organizationId, "pending-return");
  writeSessionStorage(transactionKey, "1");
  if (blocksPendingReturn) writeSessionStorage(pendingReturnKey, "1");
  return readSessionStorage(transactionKey) === "1" &&
    (!blocksPendingReturn || readSessionStorage(pendingReturnKey) === "1");
}

const checkoutTrackingTimeoutMs = 3 * 60 * 1000;

export default function BillingPage() {
  const [entitlements, setEntitlements] = useState<EntitlementsResponse | null>(
    null,
  );
  const [subscription, setSubscription] =
    useState<BillingSubscription | null>(null);
  const [offeredPlans, setOfferedPlans] = useState<OfferedPlan[]>([]);
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [openCheckout, setOpenCheckout] = useState(false);
  const [openCheckoutTransactionId, setOpenCheckoutTransactionId] =
    useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [checkoutCanceled, setCheckoutCanceled] = useState(false);
  const canceledRef = useRef<HTMLParagraphElement>(null);
  const [disabled, setDisabled] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [checkoutCompleted, setCheckoutCompleted] = useState(false);
  const [checkoutNoticeDismissed, setCheckoutNoticeDismissed] = useState(false);
  const [trackingCheckout, setTrackingCheckout] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadFailedAfterEnabled, setLoadFailedAfterEnabled] = useState(false);
  const [selectedInterval, setSelectedInterval] =
    useState<BillingInterval>("month");
  const [extraSeatsByPlan, setExtraSeatsByPlan] = useState<
    Record<string, number>
  >({});
  const [changeDialog, setChangeDialog] =
    useState<ChangeDialogTarget | null>(null);
  const [trialCheckoutDialog, setTrialCheckoutDialog] =
    useState<TrialCheckoutDialogTarget | null>(null);
  const [trialCheckoutRefreshPending, setTrialCheckoutRefreshPending] =
    useState(false);
  const [trialCheckoutRefreshFailed, setTrialCheckoutRefreshFailed] =
    useState(false);
  const [trialCheckoutPending, setTrialCheckoutPending] = useState(false);
  const [trialCheckoutError, setTrialCheckoutError] = useState<string | null>(
    null,
  );
  const loadSeqRef = useRef(0);
  const latestAcceptedLoadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const userSelectedIntervalRef = useRef(false);
  const initialLoadRef = useRef(true);
  const organizationIdRef = useRef<string | null>(null);
  const checkoutTrackingRef = useRef(false);
  const checkoutTransactionRef = useRef<string | null>(null);
  const rejectedCheckoutTransactionRef = useRef(false);
  const checkoutTrackingStartedAtRef = useRef<number | null>(null);
  const lastSlowCheckoutPollAtRef = useRef<number | null>(null);
  const paidBannerRefreshRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const plansHeadingRef = useRef<HTMLHeadingElement>(null);
  const checkoutNoticeRef = useRef<HTMLDivElement>(null);
  const trialCheckoutRefreshPendingRef = useRef(false);
  const pendingTrialCheckoutActionRef = useRef<TrialCheckoutPendingAction | null>(
    null,
  );
  const trialCheckoutPendingRef = useRef(false);
  const trialCheckoutReturnFocusRef = useRef<HTMLElement | null>(null);
  const trialCheckoutDialogRef = useRef<HTMLDivElement>(null);
  const trialCheckoutCancelRef = useRef<HTMLButtonElement>(null);
  const trialCheckoutConfirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const availableIntervals = useMemo(() => {
    const intervals: BillingInterval[] = [];

    for (const plan of offeredPlans) {
      if (!intervals.includes(plan.interval)) {
        intervals.push(plan.interval);
      }
    }

    return intervals;
  }, [offeredPlans]);

  const visiblePlans = useMemo(
    () => offeredPlans.filter((plan) => plan.interval === selectedInterval),
    [offeredPlans, selectedInterval],
  );

  const handleActionError = useCallback((caught: unknown) => {
    if (caught instanceof FactroveApiError) {
      if (caught.status === 401) {
        window.location.assign(authPageHref("login", "/billing"));
        return;
      }

      setActionError(caught.message);
      return;
    }

    setActionError("Action failed. Try again.");
  }, []);

  const redirectToSafeUrl = useCallback((url: string) => {
    if (!isSafeHttpUrl(url)) {
      setActionError("Received an invalid redirect URL.");
      return;
    }

    window.location.assign(url);
  }, []);

  const clearPendingTrialCheckoutRefresh = useCallback(() => {
    trialCheckoutRefreshPendingRef.current = false;
    pendingTrialCheckoutActionRef.current = null;
    setTrialCheckoutRefreshPending(false);
    setTrialCheckoutRefreshFailed(false);
  }, []);

  const loadData = useCallback(async (options: { preserveDialog?: boolean; background?: boolean; preservePageOnFailure?: boolean } = {}): Promise<BillingLoadResult | null> => {
    const seq = ++loadSeqRef.current;
    if (!options.background) setOwnerOnly(false);
    if (!options.preserveDialog) {
      setChangeDialog(null);
      setTrialCheckoutDialog(null);
      setTrialCheckoutError(null);
    }
    if (initialLoadRef.current && !options.background) setIsLoading(true);
    if (!options.background) {
      setActionError(null);
      setLoadFailedAfterEnabled(false);
    }

    const client = createWebClient();

    let entitlementsResponse: EntitlementsResponse;
    try {
      const organization = await getEntitlementsWithOrganization(client);
      if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;
      if (organization === null) {
        latestAcceptedLoadSeqRef.current = seq;
        organizationIdRef.current = null;
        clearPendingTrialCheckoutRefresh();
        window.location.assign("/onboarding");
        return null;
      }
      organizationIdRef.current = organization.organizationId;
      entitlementsResponse = organization.entitlements;
    } catch (caught) {
      if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;
      if (options.background && !(caught instanceof FactroveApiError && caught.status === 401)) return null;
      const isAuthError = caught instanceof FactroveApiError && caught.status === 401;
      const isForbidden = caught instanceof FactroveApiError && caught.status === 403 && caught.code === "FORBIDDEN";
      if (options.preservePageOnFailure && !isAuthError && !isForbidden) {
        setTrialCheckoutRefreshFailed(true);
        handleActionError(caught);
        return null;
      }
      organizationIdRef.current = null;
      if (isAuthError) {
        const enabled = await billingEnabledForInstance();
        if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;
        latestAcceptedLoadSeqRef.current = seq;
        if (enabled) window.location.assign(authPageHref("login", "/billing"));
        else setDisabled(true);
      } else {
        latestAcceptedLoadSeqRef.current = seq;
        setDisabled(true);
      }
      clearPendingTrialCheckoutRefresh();
      setEntitlements(null);
      setSubscription(null);
      setOfferedPlans([]);
      setOpenCheckout(false);
      setOpenCheckoutTransactionId(null);
      setChangeDialog(null);
      setTrialCheckoutDialog(null);
      setTrialCheckoutError(null);
      setIsLoading(false);
      return null;
    }

    if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;

    if (entitlementsResponse.billing?.enabled !== true) {
      latestAcceptedLoadSeqRef.current = seq;
      clearPendingTrialCheckoutRefresh();
      setDisabled(true);
      setEntitlements(null);
      setSubscription(null);
      setOfferedPlans([]);
      setOpenCheckout(false);
      setOpenCheckoutTransactionId(null);
      setActionError(null);
      setTrialCheckoutDialog(null);
      setTrialCheckoutError(null);
      setIsLoading(false);
      return null;
    }

    try {
      const [
        {
          subscription: subscriptionResponse,
          canManage: canManageResponse,
          openCheckout: openCheckoutResponse,
          openCheckoutTransactionId: openCheckoutTransactionIdResponse,
        },
        { plans: offeredPlansResponse },
      ] = await Promise.all([
        client.getBillingSubscription(),
        client.listOfferedPlans(),
      ]);

      if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;
      latestAcceptedLoadSeqRef.current = seq;

      setEntitlements(entitlementsResponse);
      setSubscription(subscriptionResponse);
      setOfferedPlans(offeredPlansResponse);
      if (
        subscriptionResponse !== null ||
        entitlementsResponse.status !== "active"
      ) {
        setTrialCheckoutDialog(null);
        setTrialCheckoutError(null);
      }
      if (subscriptionResponse !== null && !userSelectedIntervalRef.current) {
        setSelectedInterval(subscriptionResponse.interval);
      }
      setSuspended(entitlementsResponse.status === "suspended");
      setOwnerOnly(canManageResponse !== true);
      setOpenCheckout(openCheckoutResponse === true);
      setOpenCheckoutTransactionId(openCheckoutTransactionIdResponse ?? null);
      setDisabled(false);
      setLoadFailedAfterEnabled(false);
      setIsLoading(false);
      initialLoadRef.current = false;
      const checkoutReturned = checkoutTrackingRef.current || new URL(window.location.href).searchParams.get("checkout") === "completed";
      const urlTransactionId = checkoutReturned ? new URL(window.location.href).searchParams.get("_ptxn") : null;
      const returnedTransactionId = checkoutReturned
        ? urlTransactionId ?? checkoutTransactionRef.current ?? null
        : null;
      const organizationId = organizationIdRef.current;
      const rejectedCurrentReturn = checkoutTransactionRef.current !== null &&
        returnedTransactionId === checkoutTransactionRef.current &&
        rejectedCheckoutTransactionRef.current;
      const rejectedFromStorage = organizationId !== null &&
        (
          (returnedTransactionId !== null &&
            readSessionStorage(checkoutRejectedStorageKey(organizationId, returnedTransactionId)) === "1") ||
          (urlTransactionId === null &&
            readSessionStorage(checkoutRejectedStorageKey(organizationId, "pending-return")) === "1")
        );
      rejectedCheckoutTransactionRef.current = checkoutReturned &&
        (rejectedCurrentReturn || rejectedFromStorage);
      let transactionConfirmed = true;
      let transactionSettled = false;
      let confirmedSubscriptionResponse = subscriptionResponse;
      if (checkoutReturned && returnedTransactionId !== null && !rejectedCheckoutTransactionRef.current) {
        try {
          const result = await client.getCheckoutConfirmation(returnedTransactionId);
          transactionConfirmed = result.confirmed === true;
          transactionSettled = result.settled === true || (result.confirmed === true && result.settled === undefined && subscriptionResponse?.source === "provider");
          rejectedCheckoutTransactionRef.current = false;
          if (organizationId !== null) {
            removeSessionStorage(checkoutRejectedStorageKey(organizationId, returnedTransactionId));
          }
          writeSessionStorage(checkoutTransactionStorageKey, returnedTransactionId);
          if (result.confirmed === undefined || result.settled === true || (result.confirmed === true && subscriptionResponse?.source === "provider")) {
            confirmedSubscriptionResponse = (await client.getBillingSubscription()).subscription;
            if (mountedRef.current && seq >= latestAcceptedLoadSeqRef.current) {
              setSubscription(confirmedSubscriptionResponse);
              if (confirmedSubscriptionResponse !== null && !userSelectedIntervalRef.current) {
                setSelectedInterval(confirmedSubscriptionResponse.interval);
              }
            }
          }
        } catch (error) {
          transactionConfirmed = false;
          if (error instanceof FactroveApiError && (error.status === 400 || error.status === 404)) {
            rejectedCheckoutTransactionRef.current = true;
            const rejectionPersisted = persistCheckoutRejection(
              organizationId,
              returnedTransactionId,
              subscriptionResponse,
            );
            if (rejectionPersisted) {
              checkoutTransactionRef.current = null;
              removeSessionStorage(checkoutTransactionStorageKey);
              const url = new URL(window.location.href);
              url.searchParams.delete("_ptxn");
              window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
            } else {
              checkoutTransactionRef.current = returnedTransactionId;
            }
            confirmedSubscriptionResponse = (await client.getBillingSubscription().catch(() => ({ subscription: subscriptionResponse }))).subscription;
            if (mountedRef.current && seq >= latestAcceptedLoadSeqRef.current) {
              setSubscription(confirmedSubscriptionResponse);
              if (confirmedSubscriptionResponse !== null && !userSelectedIntervalRef.current) {
                setSelectedInterval(confirmedSubscriptionResponse.interval);
              }
            }
          }
        }
      }
      if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;
      const confirmedCheckout = checkoutReturned && transactionConfirmed && !rejectedCheckoutTransactionRef.current && checkoutReturnConfirmed({
        hasConfirmedReturnTransaction: returnedTransactionId !== null && transactionSettled,
        hasOpenCheckout: openCheckoutResponse === true,
        isActiveProviderSubscription:
          confirmedSubscriptionResponse?.source === "provider" &&
          confirmedSubscriptionResponse.status === "active",
      });
      if (confirmedCheckout) {
        if (checkoutNoticeRef.current?.contains(document.activeElement)) {
          plansHeadingRef.current?.focus();
        }
        setCheckoutCompleted(false);
        setTrackingCheckout(false);
        checkoutTrackingRef.current = false;
        checkoutTransactionRef.current = null;
        rejectedCheckoutTransactionRef.current = false;
        if (organizationId !== null) {
          if (returnedTransactionId !== null) {
            removeSessionStorage(checkoutRejectedStorageKey(organizationId, returnedTransactionId));
          }
          removeSessionStorage(checkoutRejectedStorageKey(organizationId, "pending-return"));
        }
        removeSessionStorage(checkoutTransactionStorageKey);
        checkoutTrackingStartedAtRef.current = null;
        const url = new URL(window.location.href);
        if (url.searchParams.has("checkout") || url.searchParams.has("_ptxn")) {
          url.searchParams.delete("checkout");
          url.searchParams.delete("_ptxn");
          window.history.replaceState(
            window.history.state,
            "",
            `${url.pathname}${url.search}${url.hash}`,
          );
        }
        paidBannerRefreshRef.current = true;
        window.dispatchEvent(new Event("factrove:entitlements-refresh"));
      }
      if (subscriptionResponse?.source === "provider" && subscriptionResponse.status === "active") {
        if (!paidBannerRefreshRef.current) {
          paidBannerRefreshRef.current = true;
          window.dispatchEvent(new Event("factrove:entitlements-refresh"));
        }
      } else {
        paidBannerRefreshRef.current = false;
      }
      const acceptedResult = {
        entitlements: entitlementsResponse,
        subscription: confirmedSubscriptionResponse,
      };
      resolvePendingTrialCheckoutAction(acceptedResult);
      return acceptedResult;
    } catch (caught) {
      if (!mountedRef.current || seq < latestAcceptedLoadSeqRef.current) return null;

      const isAuthError = caught instanceof FactroveApiError && caught.status === 401;
      const isForbidden = caught instanceof FactroveApiError && caught.status === 403 && caught.code === "FORBIDDEN";
      if (isForbidden) {
        setSuspended(entitlementsResponse.status === "suspended");
        setOwnerOnly(true);
      } else if (!options.background) {
        if (options.preservePageOnFailure) setTrialCheckoutRefreshFailed(true);
        else setLoadFailedAfterEnabled(true);
        handleActionError(caught);
      }
      if (options.preservePageOnFailure && !isAuthError && !isForbidden) {
        return null;
      }
      if (!options.background || (caught instanceof FactroveApiError && (caught.status === 401 || caught.status === 403))) {
        latestAcceptedLoadSeqRef.current = seq;
        clearPendingTrialCheckoutRefresh();
        setChangeDialog(null);
        setTrialCheckoutDialog(null);
        setTrialCheckoutError(null);
        setSubscription(null);
        setOfferedPlans([]);
        setEntitlements(null);
        setOpenCheckout(false);
        setOpenCheckoutTransactionId(null);
        setIsLoading(false);
      }
      return null;
    }
  }, [clearPendingTrialCheckoutRefresh, handleActionError]);

  // A refused action may mean the caller is no longer an owner, so the server decides what to show.
  const handleFailedAction = useCallback(
    async (caught: unknown) => {
      if (caught instanceof FactroveApiError && caught.status === 403 && caught.code === "FORBIDDEN") {
        await loadData();
        if (mountedRef.current) setActionError(caught.message);
        return;
      }

      handleActionError(caught);
    },
    [handleActionError, loadData],
  );

  const startCheckout = useCallback(
    async (plan: OfferedPlan, extraSeats: number) => {
      const client = createWebClient();
      setActionError(null);

      const response = await client.createCheckoutSession({
        plan: plan.key,
        interval: plan.interval,
        extraSeats,
      });

      if (organizationIdRef.current !== null) {
        removeSessionStorage(checkoutRejectedStorageKey(organizationIdRef.current, "pending-return"));
      }
      redirectToSafeUrl(response.url);
    },
    [redirectToSafeUrl],
  );

  const subscribe = useCallback(
    async (plan: OfferedPlan, extraSeats: number) => {
      try {
        await startCheckout(plan, extraSeats);
      } catch (caught) {
        await handleFailedAction(caught);
      }
    },
    [handleFailedAction, startCheckout],
  );

  const resolvePendingTrialCheckoutAction = useCallback(
    (refreshed: BillingLoadResult) => {
      const action = pendingTrialCheckoutActionRef.current;
      if (action === null) {
        return;
      }

      clearPendingTrialCheckoutRefresh();

      if (
        refreshed.subscription === null &&
        refreshed.entitlements.status === "active"
      ) {
        trialCheckoutReturnFocusRef.current = action.opener;
        setTrialCheckoutError(null);
        setTrialCheckoutDialog({
          plan: action.plan,
          extraSeats: action.extraSeats,
        });
        return;
      }

      const canSubscribe =
        refreshed.subscription === null ||
        refreshed.subscription.source === "grant" ||
        refreshed.subscription.status === "canceled";
      if (!canSubscribe) {
        return;
      }

      void subscribe(action.plan, action.extraSeats);
    },
    [clearPendingTrialCheckoutRefresh, subscribe],
  );

  const completeTrialCheckoutRefresh = useCallback(
    async () => {
      await loadData({
        preserveDialog: true,
        preservePageOnFailure: true,
      });
      if (!mountedRef.current) {
        clearPendingTrialCheckoutRefresh();
        return;
      }
      if (pendingTrialCheckoutActionRef.current !== null) {
        setTrialCheckoutRefreshFailed(true);
      }
    },
    [clearPendingTrialCheckoutRefresh, loadData],
  );

  const openTrialCheckoutDialog = useCallback(
    async (plan: OfferedPlan, extraSeats: number, opener: HTMLElement) => {
      if (
        trialCheckoutRefreshPendingRef.current ||
        trialCheckoutPendingRef.current
      ) {
        return;
      }

      trialCheckoutRefreshPendingRef.current = true;
      pendingTrialCheckoutActionRef.current = { plan, extraSeats, opener };
      setTrialCheckoutRefreshPending(true);
      await completeTrialCheckoutRefresh();
    },
    [completeTrialCheckoutRefresh],
  );

  const retryFailedLoad = useCallback(() => {
    if (pendingTrialCheckoutActionRef.current !== null) {
      void completeTrialCheckoutRefresh();
      return;
    }

    void loadData();
  }, [completeTrialCheckoutRefresh, loadData]);

  const restoreTrialCheckoutFocus = useCallback(() => {
    const target = trialCheckoutReturnFocusRef.current;
    trialCheckoutReturnFocusRef.current = null;
    focusEnabled(target);
  }, []);

  const cancelTrialCheckout = useCallback(() => {
    if (trialCheckoutPendingRef.current) {
      return;
    }

    setTrialCheckoutDialog(null);
    setTrialCheckoutError(null);
  }, []);

  const confirmTrialCheckout = useCallback(async () => {
    const target = trialCheckoutDialog;
    if (trialCheckoutPendingRef.current || target === null) {
      return;
    }

    trialCheckoutPendingRef.current = true;
    setTrialCheckoutPending(true);
    setTrialCheckoutError(null);
    trialCheckoutConfirmRef.current?.focus();

    try {
      await startCheckout(target.plan, target.extraSeats);
      if (mountedRef.current) {
        setTrialCheckoutDialog(null);
      }
    } catch (caught) {
      if (!mountedRef.current) {
        return;
      }

      if (caught instanceof FactroveApiError) {
        if (caught.status === 401) {
          window.location.assign(authPageHref("login", "/billing"));
          return;
        }

        if (caught.status === 403 && caught.code === "FORBIDDEN") {
          await loadData();
          if (mountedRef.current) setActionError(caught.message);
          return;
        }

        setTrialCheckoutError(caught.message);
        return;
      }

      setTrialCheckoutError("Checkout could not be opened. Try again.");
    } finally {
      trialCheckoutPendingRef.current = false;
      if (mountedRef.current) setTrialCheckoutPending(false);
    }
  }, [loadData, startCheckout, trialCheckoutDialog]);

  const openPortal = useCallback(async () => {
    const client = createWebClient();
    setActionError(null);

    try {
      const response = await client.createPortalSession();
      redirectToSafeUrl(response.url);
    } catch (caught) {
      await handleFailedAction(caught);
    }
  }, [handleFailedAction, redirectToSafeUrl]);

  const cancelCheckout = useCallback(async () => {
    const client = createWebClient();
    setActionError(null);
    setCanceling(true);
    setCheckoutCanceled(false);

    try {
      if (!openCheckoutTransactionId) {
        await loadData();
        return;
      }

      await client.cancelCheckoutSession(openCheckoutTransactionId);
      await loadData();
      if (mountedRef.current) setCheckoutCanceled(true);
    } catch (caught) {
      if (caught instanceof FactroveApiError && caught.code === "SUBSCRIPTION_EXISTS") {
        // The checkout was paid meanwhile. Show what the server has now, with its reason.
        await loadData();
        if (mountedRef.current) setActionError(caught.message);
        return;
      }

      await handleFailedAction(caught);
    } finally {
      if (mountedRef.current) setCanceling(false);
    }
  }, [handleFailedAction, loadData, openCheckoutTransactionId]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const checkoutReturned = query.get("checkout") === "completed";
    setCheckoutCompleted(checkoutReturned);
    checkoutTrackingRef.current = checkoutReturned;
    checkoutTransactionRef.current = checkoutReturned ? query.get("_ptxn") : null;
    rejectedCheckoutTransactionRef.current = false;
    if (checkoutTransactionRef.current !== null) {
      writeSessionStorage(checkoutTransactionStorageKey, checkoutTransactionRef.current);
    }
    checkoutTrackingStartedAtRef.current = checkoutReturned ? Date.now() : null;
    lastSlowCheckoutPollAtRef.current = null;
    setTrackingCheckout(checkoutReturned);
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!trackingCheckout) return;
    const poll = async (force = false) => {
      const startedAt = checkoutTrackingStartedAtRef.current;
      const now = Date.now();
      if (!checkoutPollDue({
        startedAt,
        now,
        lastPollAt: lastSlowCheckoutPollAtRef.current,
        timeoutMs: checkoutTrackingTimeoutMs,
        force,
      })) return;
      if (startedAt !== null && now - startedAt >= checkoutTrackingTimeoutMs) lastSlowCheckoutPollAtRef.current = now;
      if (pollInFlightRef.current) return;
      const id = checkoutTransactionRef.current ?? new URL(window.location.href).searchParams.get("_ptxn");
      if (!id || rejectedCheckoutTransactionRef.current) {
        pollInFlightRef.current = true;
        try {
          await loadData({ preserveDialog: true, background: true });
        } finally {
          pollInFlightRef.current = false;
        }
        return;
      }
      pollInFlightRef.current = true;
      try {
        const client = createWebClient();
        const result = await client.getCheckoutConfirmation(id);
        const confirmed = (result.settled ?? result.confirmed) === true;
        if ((confirmed || result.confirmed === undefined) && mountedRef.current) {
          await loadData({ preserveDialog: true, background: true });
        }
      } catch (error) {
        if (error instanceof FactroveApiError && (error.status === 400 || error.status === 404) && mountedRef.current) {
          rejectedCheckoutTransactionRef.current = true;
          const rejectionPersisted = persistCheckoutRejection(
            organizationIdRef.current,
            id,
            subscription,
          );
          if (rejectionPersisted) {
            checkoutTransactionRef.current = null;
            removeSessionStorage(checkoutTransactionStorageKey);
            const url = new URL(window.location.href);
            url.searchParams.delete("_ptxn");
            window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
          } else {
            checkoutTransactionRef.current = id;
          }
          await loadData({ preserveDialog: true, background: true });
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 5000);
    const focus = () => void poll(true);
    window.addEventListener("focus", focus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [loadData, trackingCheckout]);

  // The Cancel checkout button is gone by now, so focus moves to the result.
  useEffect(() => {
    if (checkoutCanceled && !isLoading) {
      canceledRef.current?.focus();
    }
  }, [checkoutCanceled, isLoading]);

  const bannerText = entitlements?.banner?.text;
  const trialDaysRemaining = trialCheckoutDaysRemaining(bannerText);
  const trialPlanSeats =
    offeredPlans.find((plan) => plan.key === "team")?.includedSeats ?? null;
  const trialSeats = trialPlanSeats ?? entitlements?.limits.members ?? null;
  const isTrialOrganization =
    subscription === null && entitlements?.status === "active";
  const matchingPlan =
    subscription !== null
      ? offeredPlans.find(
          (plan) =>
            plan.key === subscription.plan &&
            plan.interval === subscription.interval,
        ) ?? null
      : null;
  const subscriptionSeatLimit =
    subscription !== null
      ? matchingPlan !== null
        ? matchingPlan.includedSeats + subscription.extraSeats
        : entitlements?.limits.members ?? null
      : null;
  const periodDate =
    subscription !== null ? formatDateUtc(subscription.currentPeriodEnd) : null;
  const canChangeProviderPlan =
    subscription !== null &&
    subscription.source === "provider" &&
    subscription.status !== "canceled" &&
    subscription.status !== "past_due" &&
    subscription.status !== "paused" &&
    !subscription.cancelAtPeriodEnd;
  const returnTracksOpenCheckout =
    openCheckout &&
    checkoutTransactionRef.current !== null &&
    checkoutTransactionRef.current === openCheckoutTransactionId;
  const showCancelCheckout =
    openCheckout &&
    (!checkoutCompleted ||
      (checkoutNoticeDismissed && !returnTracksOpenCheckout));
  const mainClassName = disabled || ownerOnly ? secondaryPageMainClassNoPadding : undefined;

  return (
    <SecondaryPageShell
      // A suspended organization's library redirects here, so there is nowhere to go back to.
      back={ownerOnly && suspended ? null : { href: "/", label: "Back to library" }}
      mainClassName={mainClassName}
    >
      {disabled ? (
        <NotFoundNotice
          heading="Page not found"
          body="This page is not available on this server."
          statusLine="page not found"
        />
      ) : ownerOnly ? (
        <NotFoundNotice
          heading={suspended ? "Access is suspended" : "Billing is for owners"}
          body={
            suspended
              ? "Access to this organization is suspended. Ask an organization owner to update the subscription."
              : "Only an organization owner can view billing."
          }
          statusLine={suspended ? "access suspended" : "owners only"}
        />
      ) : (
        <>
          {checkoutCompleted && !checkoutNoticeDismissed &&
            !isLoading &&
            !disabled &&
            entitlements !== null &&
            entitlements.billing?.enabled === true && (
            <Alert ref={checkoutNoticeRef} className="mb-4">
              <AlertDescription>
                Checkout completed. Your subscription will update shortly.
              </AlertDescription>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Dismiss checkout notice"
                onClick={() => {
                  setCheckoutNoticeDismissed(true);
                  if (!returnTracksOpenCheckout) {
                    setCheckoutCompleted(false);
                  }
                  focusAfterCheckoutNoticeDismissal(plansHeadingRef.current);
                  const url = new URL(window.location.href);
                  url.searchParams.delete("checkout");
                  window.history.replaceState(
                    window.history.state,
                    "",
                    `${url.pathname}${url.search}${url.hash}`,
                  );
                }}
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
              <Button
                onClick={() => {
                  void loadData();
                }}
              >
                Refresh
              </Button>
            </Alert>
          )}

          {checkoutCanceled && !isLoading && !openCheckout && (
            <p
              ref={canceledRef}
              tabIndex={-1}
              role="status"
              className="mb-4 rounded-2xl bg-white px-5 py-4 text-sm shadow-sm ring-1 ring-foreground/10 outline-none"
            >
              No checkout is open now.
            </p>
          )}

          {actionError !== null && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{actionError}</AlertDescription>
              {(loadFailedAfterEnabled || trialCheckoutRefreshFailed) && (
                <Button
                  onClick={() => void retryFailedLoad()}
                >
                  Retry
                </Button>
              )}
            </Alert>
          )}

          {isLoading ? (
            <div className="space-y-6">
              <Card>
                <CardContent className="space-y-3">
                  <Skeleton className="h-6 w-2/5" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-3/5" />
                </CardContent>
              </Card>
              <Card>
                <CardContent className="space-y-3">
                  <Skeleton className="h-6 w-1/3" />
                  <Skeleton className="h-4 w-full" />
                  <Skeleton className="h-4 w-4/5" />
                </CardContent>
              </Card>
              <Card>
                <CardContent className="space-y-3">
                  <Skeleton className="h-6 w-1/2" />
                  <Skeleton className="h-4 w-full" />
                </CardContent>
              </Card>
            </div>
          ) : entitlements === null ? null : (
            <>
              {entitlements.status === "suspended" && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription>
                    Access to this organization is suspended. Subscribe or
                    update your subscription to restore access.
                  </AlertDescription>
                </Alert>
              )}

              <Card className="py-6">
                <CardContent className="space-y-4 px-6">
                  {subscription === null ? (
                    entitlements.status === "active" ? (
                      <>
                        <div className="flex items-center gap-2">
                          <Badge>Trial</Badge>
                          <h2 className="text-lg font-semibold">
                            Current plan
                          </h2>
                        </div>
                        {bannerText && (
                          <p className="text-sm text-muted-foreground">
                            {bannerText}
                          </p>
                        )}
                        {entitlements.limits.members != null && (
                          <p className="text-sm text-muted-foreground">
                            {`${entitlements.limits.members} seats included`}
                          </p>
                        )}
                      </>
                    ) : entitlements.status === "suspended" ? (
                      <>
                        <Badge variant="destructive">Suspended</Badge>
                        {bannerText && (
                          <p className="text-sm text-muted-foreground">
                            {bannerText}
                          </p>
                        )}
                      </>
                    ) : null
                  ) : subscription.source === "grant" ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">Complimentary</Badge>
                        <h2 className="text-lg font-semibold">
                          {formatPlanName(subscription.plan)}{" "}
                          {formatIntervalAdjective(subscription.interval)}
                        </h2>
                      </div>
                      {subscriptionSeatLimit != null && (
                        <p className="text-sm text-muted-foreground">
                          {`${subscriptionSeatLimit} ${
                            subscriptionSeatLimit === 1
                              ? "seat"
                              : "seats"
                          } included`}
                        </p>
                      )}
                      {periodDate !== null &&
                        subscription.status !== "canceled" &&
                        subscription.status !== "paused" && (
                          <p className="text-sm text-muted-foreground">
                            {`Ends on ${periodDate}`}
                          </p>
                        )}
                      {bannerText && (
                        <p className="text-sm text-muted-foreground">
                          {bannerText}
                        </p>
                      )}
                      <p className="text-sm text-muted-foreground">
                        You can subscribe to a paid plan at any time.
                      </p>
                    </>
                  ) : subscription.source === "provider" ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge
                          variant={
                            subscription.status === "past_due" ||
                            subscription.status === "canceled"
                              ? "destructive"
                              : "default"
                          }
                        >
                          {formatSubscriptionStatus(subscription.status)}
                        </Badge>
                        <h2 className="text-lg font-semibold">
                          {formatPlanName(subscription.plan)}{" "}
                          {formatIntervalAdjective(subscription.interval)}
                        </h2>
                      </div>
                      {subscriptionSeatLimit != null && (
                        <p className="text-sm text-muted-foreground">
                          {`${subscriptionSeatLimit} ${
                            subscriptionSeatLimit === 1
                              ? "seat"
                              : "seats"
                          } included`}
                        </p>
                      )}
                      {subscription.extraSeats > 0 && (
                        <p className="text-sm text-muted-foreground">
                          {`includes ${subscription.extraSeats} extra`}
                        </p>
                      )}
                      {periodDate !== null &&
                        subscription.status !== "canceled" &&
                        subscription.status !== "paused" && (
                          <p className="text-sm text-muted-foreground">
                            {subscription.cancelAtPeriodEnd
                              ? `Ends on ${periodDate}`
                              : `Renews on ${periodDate}`}
                          </p>
                        )}
                      {subscription.status === "past_due" && (
                        <Alert variant="destructive">
                          <AlertDescription>
                            Payment is past due. Update your payment method
                            to keep access.
                          </AlertDescription>
                        </Alert>
                      )}
                      {subscription.cancelAtPeriodEnd && (
                        <Alert variant="destructive">
                          <AlertDescription>
                            This subscription is set to end at the end of
                            the current billing period.
                          </AlertDescription>
                        </Alert>
                      )}
                    </>
                  ) : null}

                  {subscription !== null &&
                    subscription.source === "provider" && (
                      <div className="flex flex-wrap items-center gap-2">
                        {canChangeProviderPlan && (
                          <Button
                            onClick={(event) => {
                              setChangeDialog({ opener: event.currentTarget });
                            }}
                          >
                            Change plan or seats
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          onClick={() => {
                            void openPortal();
                          }}
                        >
                          Manage Subscription
                        </Button>
                      </div>
                    )}

                  {subscription?.source === "provider" &&
                    (subscription.status === "past_due" ||
                      subscription.status === "paused" ||
                      subscription.cancelAtPeriodEnd) && (
                      <p className="text-sm text-muted-foreground">
                        {subscription.status === "paused"
                          ? "Contact support to resume this subscription. Use Manage Subscription for other billing tasks."
                          : "Use Manage Subscription to manage this subscription in the billing portal."}
                      </p>
                    )}

                  {showCancelCheckout && (
                    <div className="flex flex-wrap items-center gap-3">
                      <p className="text-sm text-muted-foreground">
                        A checkout is still open. Until you pay or cancel it, seats are limited to its plan.
                      </p>
                      <Button
                        variant="outline"
                        disabled={canceling}
                        onClick={() => {
                          void cancelCheckout();
                        }}
                      >
                        Cancel checkout
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              <section className="mt-10 space-y-6">
                <h2 ref={plansHeadingRef} tabIndex={-1} className="text-lg font-semibold text-foreground outline-none focus-visible:ring-2 focus-visible:ring-peri-d">Plans</h2>

                {availableIntervals.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {availableIntervals.map((interval) => (
                      <Button
                        key={interval}
                        variant={
                          selectedInterval === interval
                            ? "default"
                            : "outline"
                        }
                        aria-pressed={selectedInterval === interval}
                        disabled={trialCheckoutRefreshPending}
                        onClick={() => {
                          if (trialCheckoutRefreshPendingRef.current) return;
                          setSelectedInterval(interval);
                          userSelectedIntervalRef.current = true;
                        }}
                      >
                        {formatIntervalAdjective(interval)}
                      </Button>
                    ))}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  {visiblePlans.map((plan) => {
                    const currentPlan =
                      subscription !== null &&
                      subscription.status !== "canceled" &&
                      subscription.plan === plan.key &&
                      subscription.interval === plan.interval;
                    const canSubscribe =
                      subscription === null ||
                      subscription.source === "grant" ||
                      subscription.status === "canceled";
                    const extraSeatsKey = `${plan.key}:${plan.interval}`;
                    const extraSeats =
                      extraSeatsByPlan[extraSeatsKey] ?? 0;
                    const planExtraSeats = displayedExtraSeats({
                      currentPlan,
                      offersCheckout: canSubscribe,
                      subscriptionExtraSeats: subscription?.extraSeats,
                      draftExtraSeats: extraSeats,
                    });
                    const inputId = `extra-seats-${plan.key}-${plan.interval}`;
                    const features = plan.features ?? [];

                    return (
                      <Card key={extraSeatsKey} className="py-6 h-full flex flex-col">
                        <CardContent className="flex flex-col flex-1 gap-5 px-6">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-lg font-semibold text-foreground">
                                {formatPlanName(plan.key)}
                              </h3>
                              {currentPlan && (
                                <Badge>Current plan</Badge>
                              )}
                            </div>

                            {plan.description && (
                              <p className="text-sm text-muted-foreground">
                                {plan.description}
                              </p>
                            )}
                          </div>

                          <p className="text-2xl font-semibold text-foreground">
                            {formatMoney(
                              plan.price.amount +
                                (plan.extraSeatPrice?.amount ?? 0) * planExtraSeats,
                              plan.price.currency,
                            )}
                            <span className="text-sm font-normal text-muted-foreground">
                              {` / ${plan.interval} + tax`}
                            </span>
                          </p>
                          {plan.allowsExtraSeats && (
                            <span
                              className="sr-only"
                              aria-live="polite"
                              aria-atomic="true"
                            >
                              {formatMoney(
                                plan.price.amount +
                                  (plan.extraSeatPrice?.amount ?? 0) * planExtraSeats,
                                plan.price.currency,
                              )}{" / "}
                              {plan.interval} + tax. Total seats:{" "}
                              {plan.includedSeats + planExtraSeats}.
                            </span>
                          )}
                          {plan.allowsExtraSeats && plan.extraSeatPrice && (
                            <p className="-mt-4 text-sm text-muted-foreground">
                              Base{" "}
                              {formatMoney(plan.price.amount, plan.price.currency)} +{" "}
                              {formatMoney(
                                plan.extraSeatPrice.amount,
                                plan.extraSeatPrice.currency,
                              )}{" "}
                              per extra seat / {plan.interval} + tax
                            </p>
                          )}

                          {features.length > 0 ? (
                            <ul role="list" className="grid list-none gap-2 p-0">
                              {features.map((feature, index) => (
                                <li
                                  key={`${extraSeatsKey}-feature-${index}`}
                                  className="flex items-start gap-2 text-sm leading-relaxed text-muted-foreground"
                                >
                                  <Check
                                    aria-hidden="true"
                                    className="mt-1 size-3.5 shrink-0 text-peri-d"
                                    strokeWidth={1.75}
                                  />
                                  <span>{feature}</span>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              {`${plan.includedSeats} ${
                                plan.includedSeats === 1 ? "seat" : "seats"
                              } included`}
                            </p>
                          )}

                          {plan.allowsExtraSeats && (
                            <p className="text-sm text-muted-foreground">
                              Total seats: {plan.includedSeats + planExtraSeats}
                            </p>
                          )}

                          {(canSubscribe || canChangeProviderPlan) && (
                            <div className="mt-auto space-y-3">
                              {canSubscribe ? (
                                <>
                                  {plan.allowsExtraSeats && (
                                    <div className="space-y-2">
                                      <Label htmlFor={inputId}>
                                        Extra seats
                                      </Label>
                                      <Input
                                        id={inputId}
                                        type="number"
                                        min={0}
                                        max={1000}
                                        value={extraSeats}
                                        disabled={trialCheckoutRefreshPending}
                                        className="w-28"
                                        onChange={(event) => {
                                          if (trialCheckoutRefreshPendingRef.current) {
                                            return;
                                          }
                                          const parsed =
                                            event.target.value === ""
                                              ? 0
                                              : Number(event.target.value);
                                          const normalized = Number.isFinite(
                                            parsed,
                                          )
                                            ? Math.min(
                                                1000,
                                                Math.max(0, Math.floor(parsed)),
                                              )
                                            : 0;

                                          setExtraSeatsByPlan((current) => ({
                                            ...current,
                                            [extraSeatsKey]: normalized,
                                          }));
                                        }}
                                      />
                                    </div>
                                  )}

                                  <Button
                                    aria-haspopup={
                                      isTrialOrganization ? "dialog" : undefined
                                    }
                                    disabled={trialCheckoutRefreshPending}
                                    onClick={(event) => {
                                      if (trialCheckoutRefreshPendingRef.current) {
                                        return;
                                      }
                                      if (isTrialOrganization) {
                                        void openTrialCheckoutDialog(
                                          plan,
                                          extraSeats,
                                          event.currentTarget,
                                        );
                                        return;
                                      }

                                      void subscribe(plan, extraSeats);
                                    }}
                                  >
                                    Subscribe
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  disabled={currentPlan && !plan.allowsExtraSeats}
                                  onClick={(event) => {
                                    setChangeDialog({
                                      initialPlan: plan.key,
                                      initialInterval: plan.interval,
                                      opener: event.currentTarget,
                                    });
                                  }}
                                >
                                  {currentPlan && plan.allowsExtraSeats
                                    ? "Adjust seats"
                                    : "Change to this plan"}
                                </Button>
                              )}
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              </section>

              {changeDialog !== null &&
                subscription !== null && (
                <BillingChangeDialog
                  plans={offeredPlans}
                  subscription={subscription}
                  initialPlan={changeDialog.initialPlan}
                  initialInterval={changeDialog.initialInterval}
                  returnFocusTo={changeDialog.opener ?? null}
                  onClose={() => {
                    setChangeDialog(null);
                  }}
                  onChanged={() => {
                    void loadData();
                  }}
                  onForbiddenOwner={(message) => {
                    void loadData().then(() => {
                      if (mountedRef.current) setActionError(message);
                    });
                  }}
                />
              )}

              {trialCheckoutDialog !== null && isTrialOrganization && (
                <ConfirmDialog
                  id="trial-checkout-confirm"
                  testId="trial-checkout-dialog"
                  title={`Subscribe to ${formatPlanName(
                    trialCheckoutDialog.plan.key,
                  )} ${formatIntervalAdjective(
                    trialCheckoutDialog.plan.interval,
                  )}`}
                  description={trialCheckoutNoticeDescription({
                    trialDaysRemaining,
                    trialSeats,
                    selectedPlanSeats:
                      trialCheckoutDialog.plan.includedSeats,
                  })}
                  error={trialCheckoutError}
                  confirmChildren={
                    trialCheckoutPending
                      ? "Opening checkout…"
                      : "Continue to checkout"
                  }
                  pending={trialCheckoutPending}
                  pendingBlocksCancel
                  scrollable
                  onCancel={cancelTrialCheckout}
                  onConfirm={() => void confirmTrialCheckout()}
                  onClosed={restoreTrialCheckoutFocus}
                  dialogRef={trialCheckoutDialogRef}
                  cancelRef={trialCheckoutCancelRef}
                  confirmRef={trialCheckoutConfirmRef}
                />
              )}
            </>
          )}
        </>
      )}
    </SecondaryPageShell>
  );
}
