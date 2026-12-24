# Build log

What was wrong first time, or in the starting design, and how it was fixed.

## Step 1: schema and critical SQL

Caught while turning the brief into SQL:

- **Event recorded before processing could lose a payment.** If the event id is committed
  first and processing then fails, Stripe's retry looks like a duplicate and is dropped:
  charged, no order, no refund. The event row is now inserted in the same transaction as
  the work, so a failure rolls back both.
- **A crash between commit and refund could lose the refund.** `orders` only had
  `paid | refunded`. Added `refund_pending`, committed before Stripe is called. Webhook
  retries and the cron job both finish pending refunds.
- **Exactly 30 minutes is rejected by Stripe.** The expiry must be at least 30 minutes
  after the API call, which happens after our commit. Holds last 31 minutes, and the hold
  and the Stripe session share the same expiry.
- **Refunding a late payer could strand the unit.** If the hold was still active, its unit
  became free with nobody offered it. The same transaction now offers it to the next person.

Wrong when tested:

- **The negative control proved nothing.** It removed the explicit locks from
  `release_stock` and expected over-offering, but got 0 in 5 rounds: that function's
  `UPDATE products` takes the row lock anyway. Switched to 20 parallel sweeps, where the
  explicit lock is the only protection. Without locks: over-offered in 1 of 5 rounds.
  With locks: 0 of 5, no errors. The control depends on timing, so it needs a
  deterministic interleaving before it goes into the permanent test suite.

## Step 2: Stripe code

- **`payment_method_types` no longer exists.** All 16 tests passed with it, because the
  fake Stripe accepted any parameter. The typecheck caught it: Stripe removed it from
  Checkout Sessions on 2026-09-30 and returns 400, so no payment link would have worked.
  Now `allowed_payment_method_types: ["card"]`, and the fake rejects the old name. The
  wider lesson: a fake only knows the rules we give it, so a run against real Stripe test
  mode is still required.
- **One idempotency key for two requests.** The brief uses the hold id as the refund key.
  Creating the session needs a key too, and Stripe rejects a key reused for a different
  request, so session creation uses `checkout:<hold id>`.
- **Idempotency keys expire.** After Stripe forgets a key, a retried refund fails with
  `charge_already_refunded`. That is treated as success and the existing refund recorded.

## Step 3: cron sweep

- **The sweep could take a unit from someone who had paid.** `expire_due_holds` expired
  every overdue hold, even if a payment webhook was merely late. The job now asks Stripe
  about each overdue hold first: paid ones become orders, open sessions are closed, and
  only confirmed holds are expired (new `p_confirmed` argument). If Stripe cannot answer,
  the hold waits for the next run.
- **Hold and session did not expire at the same instant.** The hold had microseconds, but
  Stripe takes whole seconds, so the session closed up to a second earlier. Four fake-clock
  tests failed on it. Hold expiry is now truncated to the second.

## Step 4: pages

- **Joining twice could have exposed someone's payment link.** The obvious handling of a
  repeated email is to send the visitor to the existing entry. Anyone could then type
  another person's address and open their private page. It now only says the email is
  already listed.
- **"Release 3 units" needs protection from double clicks.** Adding 3 to the current total
  would add twice. The form sends the total the admin was looking at, and nothing is
  released if it has changed.
- **`isAdmin` was a public endpoint.** Every export of a "use server" file can be called
  from outside. It returned nothing sensitive, but moved to its own file.

## Step 5: SQL tests and README

- **The lock test is now deterministic.** Two expiries run in a fixed overlap: the second
  must wait for the first. With the explicit locks removed it fails every time, because
  both offer their unit to the same person. This replaces the timing-based control.
- **The `stripe listen` command was out of date.** `--forward-to` now needs an event filter.
  The README's Stripe commands were checked against the help text of CLI 1.57.0.
- **Not done yet:** the manual scenarios have not been run against real Stripe.

## Deployment

- **A placeholder webhook secret would have been a hole.** The value in `.env.example` is
  public, so anyone could have signed fake "paid" events against a server still using it.
  The server started with a random secret instead, until the real one is set.

## Coverage

- **Measured only when asked: 56% of lines.** Pages, form actions and routes had been
  checked in a browser, but by a script outside the repo, so no test protected them. Added
  tests for those and for the untested failure paths: 100% of lines, 98% of branches.
  `npm run test:coverage` now fails below 90%. Coverage shows that code ran, not that it is
  right: the race tests and the run against real Stripe still matter more.
