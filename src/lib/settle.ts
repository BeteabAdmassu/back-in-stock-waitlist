import type Stripe from "stripe";
import type { Deps } from "./deps";
import { refundOrder } from "./refunds";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Turn a paid Checkout Session into an order, or refund it if the unit is gone.
 * Idempotent: throws if anything is unfinished, and calling again completes it.
 */
export async function settlePaidSession(
  deps: Deps,
  payment: {
    eventId: string;
    eventType: string;
    paidAt: Date;
    session: Stripe.Checkout.Session;
  },
): Promise<{ outcome: string; refunded: boolean }> {
  const { eventId, eventType, paidAt, session } = payment;
  // Only sessions created by this app carry metadata.hold_id. `stripe trigger` fixtures
  // and other apps on the same account do not, and are recorded but otherwise ignored.
  const holdId = session.metadata?.hold_id;
  const paymentIntent =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id;

  const { rows } = await deps.db.query<{
    outcome: string;
    order_id: string | null;
    order_status: string | null;
  }>("select * from public.settle_payment($1, $2, $3, $4, $5, $6, $7, $8)", [
    eventId,
    eventType,
    paidAt,
    session.id,
    holdId && UUID.test(holdId) ? holdId : null,
    paymentIntent ?? null,
    session.amount_total, // what Stripe charged, never a value from metadata
    session.currency,
  ]);
  const { outcome, order_id, order_status } = rows[0];

  // Also true on a repeat, which finishes a refund that failed the first time.
  const refunded = order_id !== null && order_status === "refund_pending";
  if (refunded) await refundOrder(deps, order_id);
  return { outcome, refunded };
}
