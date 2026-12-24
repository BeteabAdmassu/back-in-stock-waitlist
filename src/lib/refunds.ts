import Stripe from "stripe";
import type { Deps } from "./deps";

/**
 * Refund an order marked refund_pending. Safe to repeat and to run concurrently; throws
 * if Stripe did not accept the refund, leaving the order pending so it is retried.
 */
export async function refundOrder({ db, stripe }: Deps, orderId: string): Promise<void> {
  const { rows } = await db.query<{ hold_id: string; stripe_payment_intent: string }>(
    `select hold_id, stripe_payment_intent from public.orders
      where id = $1 and status = 'refund_pending'`,
    [orderId],
  );
  if (rows.length === 0) return;
  const { hold_id, stripe_payment_intent } = rows[0];

  const refund = await createRefund(stripe, stripe_payment_intent, hold_id);
  if (refund.status === "failed" || refund.status === "canceled") {
    throw new Error(`refund ${refund.id} for order ${orderId} is ${refund.status}`);
  }
  await db.query("select public.mark_refunded($1, $2)", [orderId, refund.id]);
}

async function createRefund(
  stripe: Stripe,
  paymentIntent: string,
  holdId: string,
): Promise<Stripe.Refund> {
  try {
    // No amount: refund whatever Stripe actually charged, in full.
    return await stripe.refunds.create(
      { payment_intent: paymentIntent, metadata: { hold_id: holdId } },
      { idempotencyKey: holdId },
    );
  } catch (error) {
    // Stripe forgets idempotency keys after a day or so, and someone may refund by hand
    // in the dashboard. Either way the money is back: record the refund that exists.
    if (error instanceof Stripe.errors.StripeError && error.code === "charge_already_refunded") {
      const existing = await stripe.refunds.list({ payment_intent: paymentIntent, limit: 10 });
      const refund = existing.data.find((r) => r.status !== "failed" && r.status !== "canceled");
      if (refund) return refund;
    }
    throw error;
  }
}
