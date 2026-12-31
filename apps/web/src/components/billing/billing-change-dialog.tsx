"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { toast } from "sonner";
import { FactroveApiError } from "@factrove/api-client";
import type {
  BillingInterval,
  BillingSubscription,
  OfferedPlan,
  PlanChangePreviewResponse,
} from "@factrove/contracts";
import { createWebClient } from "@/api/client";
import { authPageHref } from "@/auth/return-path";
import {
  formatDateUtc,
  formatIntervalAdjective,
  formatMoney,
  formatPlanName,
} from "@/components/billing/format";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface BillingChangeDialogProps {
  subscription: BillingSubscription;
  plans: OfferedPlan[];
  initialPlan?: string;
  initialInterval?: BillingInterval;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onChanged: () => void | Promise<void>;
  onForbiddenOwner?: (message: string) => void;
}

export function BillingChangeDialog({
  subscription,
  plans,
  initialPlan: initialPlanProp,
  initialInterval: initialIntervalProp,
  returnFocusTo,
  onClose,
  onChanged,
  onForbiddenOwner,
}: BillingChangeDialogProps) {
  const planSelectId = useId();
  const intervalSelectId = useId();
  const extraSeatsId = useId();
  const mountedRef = useRef(true);
  const previewSeqRef = useRef(0);

  const planKeys = useMemo(() => {
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const offered of plans) {
      if (!seen.has(offered.key)) {
        seen.add(offered.key);
        keys.push(offered.key);
      }
    }
    return keys;
  }, [plans]);

  const initialPlan =
    initialPlanProp !== undefined && planKeys.includes(initialPlanProp)
      ? initialPlanProp
      : planKeys.includes(subscription.plan)
        ? subscription.plan
        : planKeys[0] ?? subscription.plan;

  const initialAvailableIntervals = plans
    .filter((offered) => offered.key === initialPlan)
    .map((offered) => offered.interval);

  const initialInterval =
    initialIntervalProp !== undefined &&
    initialAvailableIntervals.includes(initialIntervalProp)
      ? initialIntervalProp
      : initialAvailableIntervals.includes(subscription.interval)
        ? subscription.interval
        : initialAvailableIntervals[0] ?? subscription.interval;

  const initialSelectedPlan =
    plans.find(
      (offered) =>
        offered.key === initialPlan && offered.interval === initialInterval,
    ) ?? null;

  const [plan, setPlan] = useState(initialPlan);
  const [interval, setInterval] = useState(initialInterval);
  const [extraSeats, setExtraSeats] = useState(
    initialSelectedPlan?.allowsExtraSeats ? subscription.extraSeats : 0,
  );
  const [preview, setPreview] = useState<PlanChangePreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const availableIntervals = plans
    .filter((offered) => offered.key === plan)
    .map((offered) => offered.interval);

  const selectedPlan =
    plans.find(
      (offered) => offered.key === plan && offered.interval === interval,
    ) ?? null;

  const isUnchanged =
    plan === subscription.plan &&
    interval === subscription.interval &&
    extraSeats === subscription.extraSeats;

  const clearPreviewState = () => {
    previewSeqRef.current += 1;
    setPreview(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setSubmitError(null);
  };

  const runPreview = async (
    targetPlan: string,
    targetInterval: BillingInterval,
    targetExtraSeats: number,
  ) => {
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    if (!mountedRef.current) {
      return;
    }

    setPreview(null);
    setPreviewLoading(true);
    setPreviewError(null);

    try {
      const result = await createWebClient().previewPlanChange({
        plan: targetPlan,
        interval: targetInterval,
        extraSeats: targetExtraSeats,
      });

      if (!mountedRef.current || seq !== previewSeqRef.current) {
        return;
      }

      setPreview(result);
      setPreviewError(null);
    } catch (caught) {
      if (!mountedRef.current || seq !== previewSeqRef.current) {
        return;
      }

      if (caught instanceof FactroveApiError) {
        if (caught.status === 401) {
          window.location.assign(authPageHref("login", "/billing"));
          return;
        }

        if (caught.status === 403 && caught.code === "FORBIDDEN") {
          onForbiddenOwner?.(caught.message);
          onClose();
          return;
        }
      }

      setPreviewError(
        caught instanceof FactroveApiError
          ? caught.message
          : "Could not preview this change.",
      );
    } finally {
      if (!mountedRef.current || seq !== previewSeqRef.current) {
        return;
      }

      setPreviewLoading(false);
    }
  };

  const handleConfirm = async () => {
    if (submitting || previewLoading || isUnchanged || !preview || !selectedPlan) {
      return;
    }

    setSubmitting(true);
    setSubmitError(null);

    try {
      await createWebClient().changeSubscription({
        plan,
        interval,
        extraSeats,
      });
      if (!mountedRef.current) {
        return;
      }

      toast.success(
        "Subscription change requested. It will take effect shortly.",
      );
      await onChanged();
      if (!mountedRef.current) {
        return;
      }

      onClose();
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
          onForbiddenOwner?.(caught.message);
          onClose();
          return;
        }
      }

      setSubmitError(
        caught instanceof FactroveApiError
          ? caught.message
          : "The subscription could not be updated.",
      );
    } finally {
      if (!mountedRef.current) {
        return;
      }

      setSubmitting(false);
    }
  };

  const handlePlanChange = (nextPlan: string) => {
    const nextAvailableIntervals = plans
      .filter((offered) => offered.key === nextPlan)
      .map((offered) => offered.interval);
    const nextInterval = nextAvailableIntervals.includes(interval)
      ? interval
      : nextAvailableIntervals.includes(subscription.interval)
        ? subscription.interval
        : nextAvailableIntervals[0] ?? subscription.interval;
    const nextSelectedPlan =
      plans.find(
        (offered) =>
          offered.key === nextPlan && offered.interval === nextInterval,
      ) ?? null;

    setPlan(nextPlan);
    setInterval(nextInterval);

    if (!nextSelectedPlan?.allowsExtraSeats) {
      setExtraSeats(0);
    }

    clearPreviewState();
  };

  const handleIntervalChange = (nextInterval: BillingInterval) => {
    const nextSelectedPlan =
      plans.find(
        (offered) => offered.key === plan && offered.interval === nextInterval,
      ) ?? null;

    setInterval(nextInterval);

    if (!nextSelectedPlan?.allowsExtraSeats) {
      setExtraSeats(0);
    }

    clearPreviewState();
  };

  const handleExtraSeatsChange = (rawValue: string) => {
    const parsed = Math.trunc(Number(rawValue));
    const nextExtraSeats = Number.isFinite(parsed)
      ? Math.min(1000, Math.max(0, parsed))
      : 0;

    setExtraSeats(nextExtraSeats);
    clearPreviewState();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      if (returnFocusTo?.isConnected) {
        returnFocusTo.focus();
      }
    };
  }, [returnFocusTo]);

  useEffect(() => {
    if (!isUnchanged && selectedPlan) {
      void runPreview(plan, interval, extraSeats);
    }
  }, []);

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-ink/40" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocusTo?.isConnected) {
              returnFocusTo.focus();
            }
          }}
          onEscapeKeyDown={(event) => { if (submitting) event.preventDefault(); }}
          onPointerDownOutside={(event) => { if (submitting) event.preventDefault(); }}
          className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-white p-6 shadow-xl ring-1 ring-foreground/10 focus:outline-none"
        >
          <Dialog.Title className="ft-title text-2xl text-ink">Change plan or seats</Dialog.Title>

          <div className="mt-4 space-y-4">
            <div>
              <Label htmlFor={planSelectId}>Plan</Label>
              <select
                id={planSelectId}
                value={plan}
                onChange={(event) => handlePlanChange(event.target.value)}
                className="mt-1 block w-full rounded-lg border border-border bg-white px-3 py-2 text-sm"
              >
                {planKeys.map((planKey) => (
                  <option key={planKey} value={planKey}>
                    {formatPlanName(planKey)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <Label htmlFor={intervalSelectId}>Billing interval</Label>
              <select
                id={intervalSelectId}
                value={interval}
                onChange={(event) =>
                  handleIntervalChange(event.target.value as BillingInterval)
                }
                className="mt-1 block w-full rounded-lg border border-border bg-white px-3 py-2 text-sm"
              >
                {availableIntervals.map((availableInterval) => (
                  <option key={availableInterval} value={availableInterval}>
                    {formatIntervalAdjective(availableInterval)}
                  </option>
                ))}
              </select>
            </div>

            {selectedPlan?.allowsExtraSeats && (
              <div>
                <Label htmlFor={extraSeatsId}>Extra seats</Label>
                <Input
                  id={extraSeatsId}
                  type="number"
                  min={0}
                  max={1000}
                  step={1}
                  value={extraSeats}
                  onChange={(event) =>
                    handleExtraSeatsChange(event.target.value)
                  }
                />
              </div>
            )}
          </div>

          {selectedPlan && (
            <section className="mt-4 rounded-xl border border-border bg-muted/40 p-4">
              <p className="font-semibold">{formatPlanName(selectedPlan.key)}</p>
              <p>
                {formatMoney(
                  selectedPlan.price.amount +
                    (selectedPlan.extraSeatPrice?.amount ?? 0) * extraSeats,
                  selectedPlan.price.currency,
                )}{" / "}
                {selectedPlan.interval}
              </p>
              {selectedPlan.allowsExtraSeats && selectedPlan.extraSeatPrice && (
                <p>
                  Base{" "}
                  {formatMoney(selectedPlan.price.amount, selectedPlan.price.currency)} +{" "}
                  {formatMoney(
                    selectedPlan.extraSeatPrice.amount,
                    selectedPlan.extraSeatPrice.currency,
                  )}{" "}
                  per extra seat
                </p>
              )}
              <p>Included seats: {selectedPlan.includedSeats}</p>
              <p>Total seats: {selectedPlan.includedSeats + extraSeats}</p>
              {selectedPlan.allowsExtraSeats && (
                <span className="sr-only" aria-live="polite" aria-atomic="true">
                  {formatMoney(
                    selectedPlan.price.amount +
                      (selectedPlan.extraSeatPrice?.amount ?? 0) * extraSeats,
                    selectedPlan.price.currency,
                  )}{" / "}
                  {selectedPlan.interval}. Total seats:{" "}
                  {selectedPlan.includedSeats + extraSeats}.
                </span>
              )}
            </section>
          )}

          {previewError && (
            <Alert className="mt-4">
              <AlertDescription>{previewError}</AlertDescription>
            </Alert>
          )}

          {previewLoading && (
            <p
              role="status"
              aria-busy="true"
              className="mt-4 text-base text-muted-foreground"
            >
              Loading preview…
            </p>
          )}

          {submitError && (
            <Alert className="mt-4">
              <AlertDescription>{submitError}</AlertDescription>
            </Alert>
          )}

          {preview && (
            <section className="mt-4 rounded-xl border border-border bg-muted/40 p-4">
              <p>
                Amount due now: {formatMoney(preview.amountDueNow, preview.currency)}
              </p>
              {preview.nextRecurringTotal != null && (
                <p>
                  Next recurring total including tax:{" "}
                  {formatMoney(preview.nextRecurringTotal, preview.currency)} / {interval}
                </p>
              )}
              {preview.nextRecurringTotal == null && selectedPlan && (
                <p>
                  Recurring total before tax:{" "}
                  {formatMoney(
                    selectedPlan.price.amount +
                      (selectedPlan.extraSeatPrice?.amount ?? 0) * extraSeats,
                    selectedPlan.price.currency,
                  )}{" / "}
                  {interval}
                </p>
              )}
              {((preview.prorationCredit ?? 0) > 0 ||
                ((preview.creditToBalance ?? 0) > 0 &&
                  preview.creditKind === "proration")) && (
                <p>
                  Proration credit:{" "}
                  {formatMoney(
                    preview.prorationCredit ?? preview.creditToBalance ?? 0,
                    preview.currency,
                  )}
                </p>
              )}
              {(preview.creditToBalance ?? 0) > 0 &&
                preview.creditKind !== "proration" && (
                  <p>
                    Credit to balance:{" "}
                    {formatMoney(preview.creditToBalance ?? 0, preview.currency)}
                  </p>
                )}
              {preview.nextBilledAt != null && (
                <p>
                  Next billing date: {formatDateUtc(preview.nextBilledAt)}
                </p>
              )}
            </section>
          )}

          <div className="mt-6 flex flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={
                previewLoading || submitting || isUnchanged || !selectedPlan
              }
              onClick={() => void runPreview(plan, interval, extraSeats)}
            >
              Preview change
            </Button>
            <Button
              disabled={
                submitting ||
                previewLoading ||
                isUnchanged ||
                !preview ||
                !selectedPlan
              }
              onClick={() => void handleConfirm()}
            >
              Confirm change
            </Button>
            <Button variant="outline" disabled={submitting} onClick={onClose}>
              Cancel
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
