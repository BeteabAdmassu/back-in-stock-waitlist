import type { Deps } from "./deps";

interface UnlinkedHold {
  id: string;
  waitlist_id: string;
  expires_at: Date;
  name: string;
  price_cents: number;
  currency: string;
}

/**
 * Create the Stripe session for every active hold that has none yet.
 *
 * Holds are committed before Stripe is called, so a crash in between leaves a hold
 * without a link and any later call repairs it. Safe to run concurrently: the
 * idempotency key means one hold can only ever have one session.
 */
export async function createMissingLinks(
  deps: Deps,
): Promise<{ linked: number; failed: number }> {
  const { rows } = await deps.db.query<UnlinkedHold>(
    `select h.id, h.waitlist_id, h.expires_at, p.name, p.price_cents, p.currency
       from public.holds h join public.products p on p.id = h.product_id
      where h.status = 'active' and h.stripe_session_id is null
      order by h.created_at`,
  );
  const results = await Promise.allSettled(rows.map((hold) => createLink(deps, hold)));

  let linked = 0;
  let failed = 0;
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      failed++;
      console.error(`could not create link for hold ${rows[i].id}`, result.reason);
    } else if (result.value) {
      linked++;
    }
  });
  return { linked, failed };
}

async function createLink({ db, stripe, appUrl }: Deps, hold: UnlinkedHold): Promise<boolean> {
  const personalPage = `${appUrl}/w/${hold.waitlist_id}`;
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      // Cards settle immediately, so "completed" always means paid or not paid.
      allowed_payment_method_types: ["card"],
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: hold.currency,
            unit_amount: hold.price_cents,
            product_data: { name: hold.name },
          },
        },
      ],
      client_reference_id: hold.id,
      metadata: { hold_id: hold.id },
      expires_at: Math.floor(hold.expires_at.getTime() / 1000),
      success_url: `${personalPage}?paid=1`,
      cancel_url: personalPage,
    },
    // Prefixed: the bare hold id is the refund's key, and Stripe rejects a key reused
    // for a different request.
    { idempotencyKey: `checkout:${hold.id}` },
  );

  const { rows } = await db.query<{ attached: boolean }>(
    "select public.attach_session($1, $2, $3) as attached",
    [hold.id, session.id, session.url],
  );
  if (rows[0].attached) return true;

  // The hold ended while we were calling Stripe. Close the session so nobody can pay it.
  // If this fails, a payment would still be refunded by settle_payment.
  try {
    await stripe.checkout.sessions.expire(session.id);
  } catch (error) {
    console.error(`could not expire unused session for hold ${hold.id}`, error);
  }
  return false;
}
