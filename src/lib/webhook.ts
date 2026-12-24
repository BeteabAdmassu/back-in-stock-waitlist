import type Stripe from "stripe";
import { createMissingLinks } from "./checkout";
import type { Deps } from "./deps";
import { settlePaidSession } from "./settle";

/** Verify and process one webhook delivery. Any non-2xx makes Stripe try again. */
export async function handleWebhook(
  deps: Deps,
  rawBody: string,
  signature: string | null,
): Promise<Response> {
  let event: Stripe.Event;
  try {
    event = deps.stripe.webhooks.constructEvent(rawBody, signature ?? "", deps.webhookSecret);
  } catch {
    return Response.json({ error: "invalid signature" }, { status: 400 });
  }

  try {
    const result = await processEvent(deps, event);
    return Response.json({ received: true, result });
  } catch (error) {
    console.error(`webhook ${event.id} (${event.type}) failed`, error);
    return Response.json({ error: "processing failed" }, { status: 500 });
  }
}

async function processEvent(deps: Deps, event: Stripe.Event): Promise<string> {
  switch (event.type) {
    case "checkout.session.completed":
      if (event.data.object.payment_status !== "paid") return "ignored";
      return settle(deps, event, event.data.object);
    case "checkout.session.expired":
      return expire(deps, event, event.data.object);
    default:
      return "ignored";
  }
}

async function settle(
  deps: Deps,
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
): Promise<string> {
  const { outcome, refunded } = await settlePaidSession(deps, {
    eventId: event.id,
    eventType: event.type,
    paidAt: new Date(event.created * 1000),
    session,
  });
  if (refunded) await linkNewHolds(deps); // the refused payment may have freed a unit
  return outcome;
}

async function expire(
  deps: Deps,
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
): Promise<string> {
  const { rows } = await deps.db.query<{ expired: boolean }>(
    "select public.expire_session($1, $2, $3) as expired",
    [event.id, event.type, session.id],
  );
  if (!rows[0].expired) return "ignored";
  await linkNewHolds(deps);
  return "processed";
}

/**
 * Give the next person their link now. This event is already fully processed, so a
 * failure here must not make Stripe resend it: the cron job repairs missing links.
 */
async function linkNewHolds(deps: Deps): Promise<void> {
  try {
    await createMissingLinks(deps);
  } catch (error) {
    console.error("could not create links for new holds", error);
  }
}
