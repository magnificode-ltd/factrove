# `ee/`

Cloud-only code lives here under the commercial license in `ee/LICENSE`. It is not AGPL. The rest of the repository is AGPL-3.0-or-later.

`ee/` ships in the published images and runs only with `FACTROVE_EE=true`. Self-hosted installs leave it unset and get no billing and no usage limits.

Core never imports `ee/`. `ee/` imports core.

This directory is not a pnpm workspace package. `pnpm-workspace.yaml` lists `apps/*` and `packages/*` only. `ee/web` is a private package manifest with no dependencies yet. `ee/api` is a private package with a committed `pnpm-lock.yaml` and no dependencies yet. Install `ee/api` on its own, when it has dependencies, with:

```sh
pnpm --dir ee/api install --ignore-workspace --frozen-lockfile
```

`--ignore-workspace` keeps that install out of the root lockfile.

## How the API image builds `ee/api`

The `api` target in the root `Dockerfile` copies `ee/api` into the deployed API tree, so it lands at `/app/ee/api` next to the core API at `/app`. The build stage installs it with the command above plus `--prod`, links `@factrove/api` to the API root, and compiles `src/` with TypeScript. `docker/api-entrypoint.sh` runs `/app/ee/api/dist/main.js` when `FACTROVE_EE=true`.

`ee/api/package.json` lists only ee-only packages. Packages the core API already depends on, such as `@nestjs/common`, `@nestjs/core`, `@prisma/client`, `zod` and `reflect-metadata`, are not listed. They resolve from `/app/node_modules`, so core and ee load one copy of each. The build fails if ee and core would resolve different copies, through either `require` or `import`. `scripts/ee-boundary.test.mjs` treats a package that a core manifest also declares as shared, and every other ee dependency as ee-only, which core may not import.

`src/main.ts` starts the core API through `startApi` from `@factrove/api/dist/create-app.js` and passes the ee module. `scripts/api-image-smoke.sh` boots a built image with `FACTROVE_EE` unset and with `FACTROVE_EE=true` against a throwaway PostgreSQL. Pull request CI builds the API image, which runs the shared-copy check.


## What `ee/api` adds

`src/main.ts` starts the core API with `billingApiOptions` from `src/billing/billing.module.ts`. That adds `BillingModule` and binds core's `ENTITLEMENTS` token to `PlanEntitlements` through the `entitlements` option of `startApi`.

- `src/billing/plans.ts`: plan keys, included seats, features, trial length and the deletion delay. Never change what an existing plan key includes; add a new key instead. Prices are not in code.
- `src/billing/plan-entitlements.ts`: works out each organization's state (trial, paying, grant, expired) from its `subscription` row and creation date, returns it in the core entitlements shape, and checks seats (members plus pending invitations that have not expired by the database clock) inside the caller's transaction.
- `src/billing/clock.ts`: the `CLOCK` token, so dates can be tested with a fixed clock.
- `src/billing/alerts.ts`: operational alerts by email through core's `EMAIL_SENDER`. One alert per condition and subject per 24 hours in each process. Alerts carry ids and counts only.
- `src/billing/notices.ts`: the notice schedule and the notice wording. Only the latest due notice is sent, so a missed run never sends a stale one.
- `src/billing/lifecycle.job.ts`: the daily job and hourly checkout expiry. A database advisory lock lets one instance run at a time. Checkout expiry runs first with its own budget slice, and examines least recently examined stale `creating` and open intents first while advancing unresolved rows so newer abandoned checkouts are reached. It sends each due notice to every owner of the organization and records it in `billing_notice`, so a rerun sends nothing twice. A canceled subscription's access ends at the later of its verified paid-through date and the cancellation (the row's provider revision time), and the deletion delay starts there. It purges organizations whose access ended, whose deletion date has passed, and whose owners were sent a deletion notice for that access period at least 7 days earlier. When no such notice exists and the date is passed or under 7 days away (for example, the job was enabled late), the notice states a date 7 days out, and that date is the one honoured. A notice that no owner received does not count, and the job alerts. No purge follows a deletion notice within 20 hours. An organization with no artifacts gets no deletion reminders and no late warning. A purge deletes each stored object and then its row through core. A purge never touches an organization with a current subscription or grant row, and an organization with no row that predates the grant run marker is alerted, not purged. When the marker is missing the job purges nothing and alerts. A purge re-reads the organization under a per-organization database lock (`lockOrganization` in `src/billing/purge-port.ts`) right before it claims the content, and skips it when access came back; any writer that restores access must take the same lock first. A row with a stored deletion date earlier than the grace period, or a canceled row with no paid-period end, is alerted and skipped. A run stops starting new work after 20 minutes, so it never keeps working after its lock could have lapsed; the database pool needs at least two connections. The job stays off while the mail transport is the log transport, which delivers nothing. If only some owners of an organization receive a notice, the notice stays recorded and the job alerts with the count that missed it. Processed `billing_event` rows older than 90 days are deleted.
- `src/scripts/grant-existing-orgs.ts`: `node dist/scripts/grant-existing-orgs.js --dry-run` prints counts only. Without the flag it gives each organization without a subscription row a free access row and writes the grant run marker in the same transaction. Once the marker exists a rerun changes nothing, so organizations created later are not granted.

## Subscription routes

The subscription routes are unpublished and absent from the public OpenAPI reference. They are enabled by `PADDLE_ENVIRONMENT`, `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, and `PADDLE_CLIENT_TOKEN`; when `PADDLE_ENVIRONMENT` is empty, they answer `404 BILLING_NOT_CONFIGURED`.

- `GET /api/v1/billing/subscription`, `GET /api/v1/billing/plans`, `GET /api/v1/billing/checkout-config`, `GET /api/v1/billing/pay-transactions/:transactionId`, `POST /api/v1/billing/pay-transactions/:transactionId`, `POST /api/v1/billing/checkout-sessions`, `POST /api/v1/billing/portal-sessions`, `POST /api/v1/billing/plan-change-previews`, `PUT /api/v1/billing/subscription`, and `DELETE /api/v1/billing/checkout-sessions`: signed-in session, owner only.
- `POST /api/v1/billing/webhooks/paddle`: signature-authenticated, with the raw request body.

`GET /api/v1/billing/subscription` reads only the database and makes no provider calls. It returns `openCheckout: true` and `openCheckoutTransactionId` to an owner with no live provider subscription when an open checkout intent for that organization has a real transaction id and is not a `creating` placeholder. Email verification and customer-binding state do not gate that cancellable status, so the billing page offers Cancel checkout for an unverified owner or a rejected legacy customer binding. `GET /api/v1/billing/pay-transactions/:transactionId` performs the provider-backed transaction and read-only customer-binding check before reopening a purchase checkout, and writes no provider state. `POST /api/v1/billing/pay-transactions/:transactionId` performs the same classification for the pay page and records the recovery transaction id when a payment-method-change origin or automatic renewal opens payment recovery. A transaction scoped to the organization's subscription and customer is classified as recovery for a payment-method-change origin or an automatic recurring renewal reported as `past_due` even while the local subscription row is still active; a `billed` automatic renewal requires the local subscription to be past_due. Legacy customer binding runs only on origin-checked owner writes such as checkout creation or reuse, or through recovery reconciliation. `DELETE /api/v1/billing/checkout-sessions` accepts an optional `transactionId` query parameter (a Paddle transaction id matching `txn_[a-z0-9]{26}`) and cancels only the open checkout with that id; when no open checkout matches, it returns `404 CHECKOUT_NOT_FOUND`. Without the parameter, it cancels the organization's open checkout as before. It refuses a paid checkout with `409 SUBSCRIPTION_EXISTS`.

### Checkout and the provider

No route calls the provider inside a database transaction or while holding a connection. Checkout reads the subscription and intents. Before calling the provider for a new checkout it records a `creating` attempt in the same short transaction under `lockOrganization`; the attempt has a unique `creating_<uuid>` placeholder transaction id, and a fresh attempt prevents a second provider create. After the provider returns, the same row becomes `open` with the real transaction id, customer, and expected items; if the commit race is lost, the provider checkout is discarded and no URL is returned. Attribution and purge never send the placeholder to the provider.

An open intent limits a trial or grant organization to that plan's seats and holds back a purge. A `creating` attempt also holds back a purge, blocks a replacement checkout, and is refused if purge has already claimed an artifact. Immediately before `POST /transactions` the attempt records `transactionDispatched=true` and a checkout send deadline. The provider adapter refuses the transaction POST once that deadline has passed, and records a definitive refusal to send (`transactionSendRefused=true`) when it rejects before the request starts; a worker that fails before committing dispatch also records `transactionSendRefused=true`. An attempt known not to have been sent (`transactionDispatched=false` or `transactionSendRefused=true`) expires after 24 hours. A dispatched attempt without a recorded refusal may have reached Paddle, so an empty transaction lookup, whether before or after the deadline, never resolves it: it stays `creating` and blocks replacement checkout and purge until a provider outcome is confirmed (for example, the transaction is found or canceled) or an operator resolves it. Reconciliation closes a `creating` attempt only after 24 hours when it was never dispatched, the adapter recorded a refusal to send, a provider lookup conclusively resolves the outcome, or an operator has resolved it, and alerts an operator to inspect the provider. A recovered draft that fails finalization is canceled; if the cancellation races with payment, recovery re-reads the transaction details and completes the intent only when its customer, items and binding match. Any recovered paid or completed transaction whose customer, items or binding do not match the intent, including a mismatch first seen as paid and one exposed after a timed-out post-cancellation re-read, is parked as `needs_operator` and an operator is alerted. Parking records the provider subscription id when the transaction names one. Only a definitive mismatch parks: if the customer binding cannot be checked because of a provider or database error, or a matching paid transaction has no subscription id yet, the attempt stays `creating` and is retried. Replacement checkout and purge read the transaction's provider subscription lifecycle (status and revision) independently of catalog mapping, so unmappable items cannot hide a cancellation. Both remain blocked while that subscription is live or unknown and release once the provider reports it canceled; purge still honours the cancellation grace and verified paid-through date. A missing transaction (404) does not release a `needs_operator`, `refused` or `completed` intent, because it can also mean the wrong provider environment: only a confirmed cancellation of the intent's recorded subscription does. The lifecycle job cancels a draft or ready checkout older than 24 hours and closes the intent once the provider reports it canceled; it runs this expiry hourly while the job is enabled. With the job off, an owner cancels it in the web app.

A possibly-sent checkout attempt whose transaction cannot be found stays `creating` and blocks replacement checkout and purge. Neither an empty transaction list nor age alone resolves it. Only an operator can resolve that case: the operator must confirm with Paddle that no transaction created from the attempt exists and no transaction POST can still land, then set that `billing_checkout_intent` row's `status` to `closed` (or delete the row). If Paddle does have a transaction from the attempt, settle or cancel it according to its status and ensure no live subscription remains before closing the intent. For a parked `needs_operator` mismatch, see [Releasing a quarantined payment](#releasing-a-quarantined-payment). There is no HTTP endpoint for this.

### Releasing a quarantined payment

A `needs_operator` intent grants nothing: subscription events for it are neither applied nor discarded. Each stays unprocessed in `billing_event`, is retried with backoff, and after 12 attempts gets `failed_at` set. The operator is alerted with `subscription.checkout_intent_mismatch` while retries run, and with `billing.unprocessed_events` by the daily job while any event stays unprocessed. A subscription already stored for an organization keeps updating. There is no HTTP endpoint for any of this.

First check the transaction, its customer and its subscription in Paddle. The alert's subject is the intent id, and the intent row holds the transaction id. Then run one of the two procedures against the database, replacing each `<...>` value. Run it one statement at a time: before `COMMIT`, check that the second `UPDATE` reported exactly one row, and `ROLLBACK` otherwise. The SQL refuses to move a subscription away from another organization, but it cannot catch a subscription that was never linked or stored being given to the wrong organization, so checking in Paddle which organization paid remains essential. Both procedures first take the subscription id off any other intent that holds it, because only one intent can hold it. Find that intent beforehand with `SELECT id, organization_id, status FROM billing_checkout_intent WHERE provider_subscription_id = '<subscription id>'`, and stop to investigate if it belongs to another organization.
Detaching a completed intent also records that its purchase transaction was dispatched, so it cannot be mistaken for an operator-written legacy invoice mapping during the ownership upgrade.

#### Accept the payment

Only do this after confirming that the customer and subscription belong to the intent's organization: release does not repeat the customer binding or item checks. The organization must have no other active or paused subscription, including a trialing or past-due one.

```sql
BEGIN;
UPDATE billing_checkout_intent SET provider_subscription_id = NULL, transaction_dispatched = CASE WHEN status = 'completed' THEN true ELSE transaction_dispatched END, updated_at = now()
  WHERE provider = 'paddle' AND provider_subscription_id = '<subscription id>' AND id <> '<intent id>'
    AND organization_id = (SELECT organization_id FROM billing_checkout_intent WHERE id = '<intent id>' AND status = 'needs_operator');
UPDATE billing_checkout_intent
  SET status = 'open', provider_subscription_id = '<subscription id>', provider_customer_id = '<customer id>', updated_at = now()
  WHERE id = '<intent id>' AND status = 'needs_operator'
    AND NOT EXISTS (SELECT 1 FROM subscription s WHERE s.provider = 'paddle' AND s.provider_subscription_id = '<subscription id>' AND s.organization_id <> billing_checkout_intent.organization_id);
UPDATE billing_event SET failed_at = NULL, next_attempt_at = NULL, locked_until = NULL, attempts = 0
  WHERE provider = 'paddle' AND processed_at IS NULL AND payload->'data'->>'id' = '<subscription id>'
    AND EXISTS (SELECT 1 FROM billing_checkout_intent WHERE id = '<intent id>' AND status = 'open' AND provider_subscription_id = '<subscription id>');
COMMIT;
```

The API's periodic event drain processes the waiting events. If none was waiting, the daily job's subscription reconciliation applies the subscription.

#### Refuse the payment

First cancel the subscription and refund in Paddle, and confirm that no live subscription remains.

```sql
BEGIN;
UPDATE billing_checkout_intent SET provider_subscription_id = NULL, transaction_dispatched = CASE WHEN status = 'completed' THEN true ELSE transaction_dispatched END, updated_at = now()
  WHERE provider = 'paddle' AND provider_subscription_id = '<subscription id>' AND id <> '<intent id>'
    AND organization_id = (SELECT organization_id FROM billing_checkout_intent WHERE id = '<intent id>' AND status = 'needs_operator');
UPDATE billing_checkout_intent SET status = 'refused', provider_subscription_id = '<subscription id>', updated_at = now()
  WHERE id = '<intent id>' AND status = 'needs_operator'
    AND NOT EXISTS (SELECT 1 FROM subscription s WHERE s.provider = 'paddle' AND s.provider_subscription_id = '<subscription id>' AND s.organization_id <> billing_checkout_intent.organization_id);
UPDATE billing_event SET processed_at = now(), failed_at = NULL, next_attempt_at = NULL, locked_until = NULL
  WHERE provider = 'paddle' AND processed_at IS NULL AND payload->'data'->>'id' = '<subscription id>'
    AND EXISTS (SELECT 1 FROM billing_checkout_intent WHERE id = '<intent id>' AND status = 'refused' AND provider_subscription_id = '<subscription id>');
COMMIT;
```

A `refused` intent attributes nothing, so late events for the payment grant no access. Use `refused`, not `closed`: a `closed` intent can still be paid and attributed. Replacement checkout releases once Paddle reports the subscription canceled, and purge releases after the cancellation grace and the usual warnings. If Paddle has no subscription for the transaction, cancel the transaction there, run only the second statement, and leave `provider_subscription_id` out of it.

While the intent is `needs_operator`, checkout and purge follow the same release rules. With no subscription id to check and no readable transaction, both stay blocked.

#### Release a refused payment with no subscription

A refused intent without a subscription id keeps blocking checkout and purge while its transaction reads as completed with no subscription, or answers 404. Changing it to `closed` does not release the completed case. Only once Paddle, in the correct environment, confirms the refund and that no subscription exists or can still appear, delete the intent. It must report exactly one row.

```sql
DELETE FROM billing_checkout_intent WHERE id = '<intent id>' AND status = 'refused';
```

### Limits

Each organization has a limit, in each API process, on the routes that call the provider: 20 checkouts, 20 checkout cancels, and 20 portal sessions per 10 minutes; 60 previews, 60 pay-transaction lookups, and 10 subscription changes per minute. It can also have only 3 checkout, cancel, portal, preview, or pay-transaction operations in progress at once. Past either limit the response is `429 RATE_LIMITED` with `Retry-After`; nothing is queued.

The daily lifecycle job reconciles subscription rows with the provider and alerts when billing events remain unprocessed for over an hour.

### Pending plan changes

`PUT /api/v1/billing/subscription` reads the subscription from the provider before it changes anything. If the read fails, the request gets the provider error and nothing is stored. If the provider already has the requested plan, interval and extra seats, nothing is sent, unless that read is older than the stored row and the row shows other terms, in which case the change is sent; if the stored row still disagrees at the same revision time, with no change pending and nothing else having moved it, this request's read is applied to it. Daily reconciliation and webhooks do not correct a row that way. While a marker is held, the request gets `409` even if the provider shows the requested terms. If the stored row or its marker moved during the read, or the row turned out to be behind a request that matched it, the request gets `409` and the owner is asked to review and try again. Otherwise it stores a pending marker and then calls the provider. While the marker is set, seats are capped at the lowest of the stored, provider and requested counts, and other changes get `409 PLAN_CHANGE_IN_PROGRESS`. A canceled subscription answers `404 SUBSCRIPTION_NOT_FOUND`.

The provider adapter calls back immediately before it sends the subscription PATCH. That callback records, in one write conditional on the same operation, that the PATCH may have been sent (`pending_dispatch_may_have_sent`) and its dispatch deadline. The adapter sends nothing unless the callback succeeds, and refuses to send once the deadline has passed, so a paused worker cannot send a stale change after the reservation was replaced. A marker with an operation id and no deadline therefore sent nothing. Once it is 15 minutes old, the next `PUT` (identical or different) or daily reconciliation retires it, and its worker can no longer record a dispatch. A marker without an operation id can come from an earlier release that recorded nothing before sending, so it is not retired, and its age stands in for the deadline it never recorded: 15 minutes after it was written. The marker is removed when:

- the dispatch was never recorded, the adapter reports that it did not send, or the provider definitively rejects the PATCH with a 4xx other than 408;
- a fresh provider snapshot shows a canceled subscription;
- a fresh provider snapshot shows the requested terms. For a change the provider has not acknowledged, the read must have started after the dispatch was recorded and at least 30 seconds past the dispatch deadline, because terms seen earlier can be someone else's with this PATCH still to follow (the margin covers clock differences and a process frozen just before the send). This includes a same-revision snapshot whose own terms confirm the change;
- a webhook shows the requested terms for a change the provider already acknowledged;
- the provider acknowledged the change, 15 minutes have passed since the marker was written, and a fresh read shows other terms, so the change did not happen. For an acknowledged change, a read releases the marker only if it started after the acknowledgement. The reads are daily reconciliation (when the lifecycle job is on) and the next `PUT` for that organization.

Releasing a marker after a rejected or unsent PATCH is tried twice. If both writes fail, a marker with no recorded dispatch is retired as above, and one with a recorded dispatch is held like an ambiguous write.

An ambiguous write (a timeout, network error, or 5xx) keeps the reservation until its outcome is conclusive. Age alone never removes it: an unchanged read after the dispatch deadline does not prove the write will not land, and if the provider cannot be read, the cap stays. Both identical retries and different changes are refused. A read that differs from the stored row but carries the same revision time is applied if it shows the requested terms or a cancellation, or once an acknowledged marker's 15 minutes have passed. It never revives a canceled row. A marker never carries over to a replacement subscription. A webhook that does not show the requested terms never removes it, because it can be late. If an applied change leaves fewer seats than are in use, the operator gets a `subscription.seats_exceeded` alert.

When daily reconciliation finds a possibly sent change past its dispatch deadline and a fresh read shows neither the requested terms nor a cancellation, the operator gets a `plan_change.unresolved` alert. Such a marker is not released automatically: an unchanged provider snapshot does not prove that a timed-out or failed PATCH will never land. Only an operator can resolve that case. The operator must confirm with the provider that no PATCH for the subscription will still land, then clear that organization's pending marker fields on its `subscription` row (`pending_operation_id`, `pending_dispatch_deadline_at`, `pending_dispatch_may_have_sent` set to false, `pending_settled_at`, `pending_seat_limit`, `pending_seat_limit_at`, `pending_plan`, `pending_interval` and `pending_extra_seats`). There is no HTTP endpoint for this.

## Before turning on purges

Do these once, before setting `BILLING_PURGE_LIVE=true`:

- Legacy notice rows have `delivered_at` NULL, are not treated as warnings, and are re-sent automatically.
- Do not run old and new instances of the lifecycle job together.

## Settings

`ee/api/.env.example` lists every setting, all empty:

- `BILLING_ALERT_EMAIL`: where alerts go. When it is empty, alerts are logged and not sent.
- `BILLING_JOB_ENABLED`: set to `true` to run the hourly checkout expiry and daily lifecycle job. It is off otherwise.
- `BILLING_PURGE_LIVE`: set to `true` to let the job delete the content of organizations whose access ended. Otherwise it is a dry run that only logs and alerts counts.
- `BILLING_PURGE_MAX_ORGS`: the most organizations one run may purge (1 to 1000, default 5). A run that finds more sends an alert.
- `PADDLE_ENVIRONMENT`: `sandbox` or `production`. When it is empty, subscription routes answer `404 BILLING_NOT_CONFIGURED`.
- `PADDLE_API_KEY`: the Paddle API key. Required when `PADDLE_ENVIRONMENT` is set.
- `PADDLE_WEBHOOK_SECRET`: the Paddle webhook signing secret. Required when `PADDLE_ENVIRONMENT` is set.
- `PADDLE_CLIENT_TOKEN`: the Paddle client token. Required when `PADDLE_ENVIRONMENT` is set.

## Tests

`pnpm test` runs `node scripts/ee-api-test.mjs`. The script links the packages `ee/api` shares with the core API into `ee/api/node_modules` (the same layout as the image), builds the core API, type-checks `ee/api`, and runs `ee/api/test` with Vitest. Tests import core through the same `@factrove/api/dist/*.js` paths; `ee/api/vitest.config.ts` points them at the core sources. Integration tests use `DATABASE_URL` like the core API tests. The image build leaves `test/` out.
