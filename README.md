# Back-in-stock waitlist

A product comes back with a few units. The first people in line each get a private payment
link, held for 30 minutes. If someone does not pay in time, the next person gets the unit.

Next.js, Supabase Postgres and Stripe Checkout. **Stripe test mode only:** the app refuses
live keys.

**Live demo:** <https://waitlist.b7labs.tech>

| Page | Purpose |
|---|---|
| `/` | Join the waitlist |
| `/w/<id>` | One person's private page: place in line, payment link, result |
| `/admin` | Release units; see stock, holds, orders and waitlist |
| `/api/stripe/webhook` | Stripe events |
| `/api/cron/sweep` | Expiry and repair job, to be called every minute |

The app sends no emails. People keep their private page open or bookmarked, and an admin can
look up a lost link.

## Setup

You need Node 24, Docker (for local Supabase) and the
[Stripe CLI](https://docs.stripe.com/stripe-cli/install).

```sh
npm install
npx supabase start          # local Postgres; applies the migrations and demo data
cp .env.example .env.local  # then fill it in, see below
stripe login
```

Then run each of these in its own terminal:

```sh
npm run dev
npm run stripe:listen       # forwards Stripe events to the app
npm run cron                # calls the sweep every minute
```

`npx supabase db reset` starts over with the Jacket out of stock and 50 people waiting.

### Environment variables

| Variable | Value |
|---|---|
| `DATABASE_URL` | Postgres connection string. The example is local Supabase's default. |
| `STRIPE_SECRET_KEY` | A test key, `sk_test_...` or `rk_test_...` |
| `STRIPE_WEBHOOK_SECRET` | Output of `stripe listen --print-secret` |
| `APP_URL` | Where the app runs, `http://localhost:3000` locally |
| `CRON_SECRET` | Long random string |
| `ADMIN_PASSWORD` | Long random string |

`.env.local` is git-ignored. Never commit real values.

## Tests

```sh
npm test
npm run test:coverage   # fails below 90%
npm run typecheck
```

The tests need no Docker, network or Stripe account. They start a real Postgres server, so
races run over real connections and row locks. Stripe is a small local server called through
the real Stripe SDK, and webhook signatures are really signed and verified.

| Requirement | Test |
|---|---|
| Same event 20 times gives 1 order | `webhook.test.ts` |
| 10 parallel payments, 3 units: 3 orders, 7 refunds | `webhook.test.ts` |
| Payment after reassignment is refunded | `webhook.test.ts` |
| Unpaid hold expires, next person is offered (fake clock) | `cron.test.ts` |
| Invalid signature is rejected | `webhook.test.ts` |
| Locks hold under fixed interleavings | `sql.test.ts` |

The fake only knows the Stripe rules it was given, so run the scenarios below as well.

## Try a purchase, step by step

Works the same locally and on the live demo. No real money moves.

1. Open `/admin` and sign in with `ADMIN_PASSWORD`.
2. Leave **3** in the Units box and click **Release units**. "On hold" becomes 3, and the
   first three people in line appear under Holds.
3. Next to `person1@example.com`, click **Personal page**. It shows a countdown.
4. Click **Pay $50.00** and enter a test card on Stripe's page:

   | Field | Value |
   |---|---|
   | Card number | `4242 4242 4242 4242` |
   | Expiry | Any future date, such as `12/30` |
   | CVC | Any 3 digits, such as `123` |
   | Name, email, address | Anything made up |

5. You return to the personal page, which changes to **"It is yours"** within a few seconds.
6. In `/admin`, expect Sold 1, On hold 2, and a $50.00 order marked paid.

Unpaid holds move to the next person after about 31 minutes, so person4 and person5 appear
if person2 and person3 do not pay.

Other test cards:

| Card number | What happens |
|---|---|
| `4242 4242 4242 4242` | Payment succeeds |
| `4000 0025 0000 3155` | Asks for 3D Secure confirmation first, then succeeds |
| `4000 0000 0000 0002` | Declined; the hold stays active, so the person can try another card |

These only work in test mode. Never enter a real card.

| Problem | Likely cause |
|---|---|
| Link stays on "Being created" | Wrong `STRIPE_SECRET_KEY`, or the cron job is not running |
| Page stays on "Confirming your payment" | Wrong webhook URL or `STRIPE_WEBHOOK_SECRET` |

## Manual test plan with the Stripe CLI

Start all three terminals first, and pay with the test card above. Run SQL in Supabase Studio at http://127.0.0.1:54323.

**1. Normal purchase.** In `/admin`, release 3 units. Open a personal page from the holds
table and pay. Expect the page to change to "It is yours", with Sold 1 and On hold 2.

**2. Duplicate webhook.** Copy the `evt_...` id of `checkout.session.completed` from the
listen terminal and resend it 20 times:

```sh
# bash
for i in $(seq 20); do stripe events resend evt_123; done
# PowerShell
1..20 | ForEach-Object { stripe events resend evt_123 }
```

Expect a 200 each time, and still one order.

**3. Hold expires.** Take a session id from
`select stripe_session_id from holds where status = 'active'` and expire it now:

```sh
stripe checkout sessions expire cs_test_123
```

Expect that person's page to say the hold expired, and the next person to get a link. To
test the real timing, leave a hold unpaid for 31 minutes instead.

**4. Late payment.** Stripe closes its own page on time, so make the app give the unit away
first. Open a payment page but do not pay yet. In Studio, run:

```sql
select expire_session('manual-1', 'manual', stripe_session_id)
  from holds where id = '<the hold id>';
```

Now pay on the page you left open. Expect the order to become `refunded`, the refund to show
in the Stripe dashboard, and the next person to keep the unit.

**5. Lost webhook.** Stop the listen terminal and pay. Nothing changes at first. When the
hold's 31 minutes are up, the sweep finds the payment and creates the order
(`"recovered":1` in the cron terminal).

**6. Failure and retry.** Open a payment page, then run `npx supabase stop` and pay. The
listen terminal shows a 500. Run `npx supabase start`, then `stripe events resend evt_123`.
Expect exactly one order.

**7. Unrelated events.** `stripe trigger checkout.session.completed` sends a session this app
did not create. Expect a 200 and no order.

**8. Bad signature.** Expect a 400:

```sh
curl -i -X POST localhost:3000/api/stripe/webhook -H "stripe-signature: t=1,v1=bad" -d "{}"
```

After `supabase db reset`, resending an old event returns 500: its hold no longer exists.

## Design decisions

All decisions about stock are made in Postgres functions
(`supabase/migrations/*_functions.sql`), each a single transaction. Every one that changes a
hold's status or stock locks the product row first and then re-reads, so decisions for one
product happen one at a time.

**1. Never oversell.** Holds are only offered for `stock_total - stock_sold - active holds`.
A payment claims its unit with `update ... where stock_sold < stock_total`. Behind both, the
constraint `stock_sold <= stock_total` stops even a buggy query.

**2. Never charge twice.** A person has one waitlist entry per product and at most one active
hold. A hold has one Stripe session, enforced by an idempotency key, and a session can be
paid once.

**3. Repeated webhooks.** The event id is stored in the same transaction as its effects. If
processing fails, both roll back and Stripe's retry is handled as new. A duplicate changes
nothing in the database, but does finish a refund that failed earlier. `orders.hold_id` and
`orders.stripe_payment_intent` are unique as a second barrier.

**4. Late payments are refunded.** If the hold is no longer active, expired before the
payment, or no unit is left, the order is saved as `refund_pending` before Stripe is called,
so a crash cannot lose the refund. Webhook retries and the sweep both finish it. The hold id
is the idempotency key, and Stripe does not refund the same payment in full twice.

**5. Simultaneous payments.** They queue on the product row lock. The second one sees the
first one's result.

Other choices:

- **Holds last 31 minutes.** Stripe requires a session to live at least 30 minutes from its
  API call, which comes just after the hold is created. Hold and session end together.
- **Lateness is judged by Stripe's event time**, not by when the webhook arrives.
- **The sweep asks Stripe before giving a unit away**, so a delayed webhook does not cost
  anyone their unit. If Stripe cannot answer, the hold waits for the next run. Overlapping
  sweeps skip each other with `SKIP LOCKED`.
- **Amounts come from Stripe's `amount_total`**, never from metadata.
- **Direct Postgres connection instead of `supabase-js`**, so tests run the same database
  code as the app. Supabase's public API roles have no access to these tables or functions.
- **Changes from the suggested schema:** added `refund_pending`, prices and checkout URLs;
  dropped the unused `skipped` status.

## Deploying

### Connect Stripe

1. Sign in at https://dashboard.stripe.com and switch to a sandbox or test mode.
2. Copy the **Secret key** from the API keys page. It must start with `sk_test_`. The
   publishable key is not needed.
3. Open **Developers → Webhooks** and click **Add destination**.
4. Select the events `checkout.session.completed` and `checkout.session.expired`. If asked
   for a payload style, choose **Snapshot**.
5. Choose **Webhook endpoint** and enter `https://<your domain>/api/stripe/webhook`.
6. Copy the endpoint's **Signing secret**, which starts with `whsec_`.
7. Put both in the server's `.env` as `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, then
   restart the app.

### Schedule the sweep

Call `/api/cron/sweep` every minute
with the header `Authorization: Bearer <CRON_SECRET>`, and alert when it does not return 200.

### With Docker and Traefik

`docker-compose.deploy.yml` runs the app, its own Postgres, and a container that calls the
sweep every minute. It expects Traefik on an external `proxy` network, and nothing but the app
is reachable from outside. Next to it, create a `.env` with the variables above, plus:

| Variable | Value |
|---|---|
| `POSTGRES_PASSWORD` | Long random string, letters and digits only |
| `DATABASE_URL` | `postgresql://postgres:<that password>@waitlist-db:5432/postgres` |
| `SEED_DEMO` | `1` to start with the Jacket and 50 demo people |

```sh
docker compose -f docker-compose.deploy.yml up -d --build
```

Run `docker compose -f docker-compose.deploy.yml up -d` after changing `.env`. Put values
that contain a `$` in single quotes, or Docker Compose will change them.

New migrations are applied on every start, before the app.

### Known limits

Joining and admin login are not rate limited, the app shows a single product,
and a refund that Stripe accepts but the bank later rejects must be handled in the Stripe
dashboard.

[NOTES.md](NOTES.md) lists what went wrong along the way and how it was fixed.
