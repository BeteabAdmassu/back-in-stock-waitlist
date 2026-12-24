import Stripe from "stripe";
import { createMissingLinks } from "./checkout";
import type { Deps } from "./deps";
import { refundOrder } from "./refunds";
import { sameSecret } from "./secret";
import { settlePaidSession } from "./settle";

const BATCH = 100;

export interface SweepResult {
  /** Payments found at Stripe whose webhook had not arrived. */
  recovered: number;
  expired: number;
  offered: number;
  linked: number;
  refunded: number;
  /** Items left for the next run. */
  failed: number;
}

export async function handleCron(deps: Deps, authorization: string | null): Promise<Response> {
  if (!sameSecret(authorization ?? "", `Bearer ${deps.cronSecret}`)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await sweep(deps);
    // Not a 200 when something is left over, so the scheduler's own alerts notice.
    return Response.json(result, { status: result.failed > 0 ? 500 : 200 });
  } catch (error) {
    console.error("sweep failed", error);
    return Response.json({ error: "sweep failed" }, { status: 500 });
  }
}

/**
 * Expire overdue holds, offer freed units, and repair anything left unfinished: missing
 * links, lost webhooks and pending refunds. Every step can be repeated and overlap with
 * webhooks or another sweep. `now` is for the tests' fake clock; the app uses the
 * database's clock.
 */
export async function sweep(deps: Deps, now: Date | null = null): Promise<SweepResult> {
  const checked = await checkOverdueHolds(deps, now);

  const { rows } = await deps.db.query<{ expired: number; offered: number }>(
    "select * from public.expire_due_holds(coalesce($1, now()), $2)",
    [now, checked.unpaid],
  );
  const links = await createMissingLinks(deps);
  const refunds = await finishRefunds(deps);

  return {
    recovered: checked.recovered,
    expired: rows[0].expired,
    offered: rows[0].offered,
    linked: links.linked,
    refunded: refunds.refunded,
    failed: checked.failed + links.failed + refunds.failed,
  };
}

/**
 * Ask Stripe about each overdue hold before giving its unit away: the customer may have
 * paid in time with the webhook still on its way. If Stripe cannot answer, the hold is
 * kept until the next run.
 */
async function checkOverdueHolds(
  deps: Deps,
  now: Date | null,
): Promise<{ unpaid: string[]; recovered: number; failed: number }> {
  const { rows } = await deps.db.query<{
    id: string;
    stripe_session_id: string;
    expires_at: Date;
  }>(
    `select id, stripe_session_id, expires_at from public.holds
      where status = 'active' and stripe_session_id is not null
        and expires_at <= coalesce($1, now())
      order by expires_at limit $2`,
    [now, BATCH],
  );

  const unpaid: string[] = [];
  let recovered = 0;
  let failed = 0;
  await Promise.all(
    rows.map(async (hold) => {
      try {
        const session = await closeSession(deps.stripe, hold.stripe_session_id);
        if (session?.payment_status !== "paid") {
          unpaid.push(hold.id);
          return;
        }
        await settlePaidSession(deps, {
          eventId: `sweep:${session.id}`,
          eventType: "sweep.session_paid",
          // Stripe takes no payment after the session expires, which is when the hold does.
          paidAt: hold.expires_at,
          session,
        });
        recovered++;
      } catch (error) {
        failed++;
        console.error(`could not check overdue hold ${hold.id}`, error);
      }
    }),
  );
  return { unpaid, recovered, failed };
}

/** The session in a final state, so it can no longer be paid. Null if Stripe has no such session. */
async function closeSession(
  stripe: Stripe,
  sessionId: string,
): Promise<Stripe.Checkout.Session | null> {
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    // If it is paid between these two calls, expire throws and the next run settles it.
    return session.status === "open" ? await stripe.checkout.sessions.expire(sessionId) : session;
  } catch (error) {
    if (error instanceof Stripe.errors.StripeError && error.code === "resource_missing") {
      return null;
    }
    throw error;
  }
}

async function finishRefunds(deps: Deps): Promise<{ refunded: number; failed: number }> {
  const { rows } = await deps.db.query<{ id: string }>(
    `select id from public.orders where status = 'refund_pending'
      order by created_at limit $1`,
    [BATCH],
  );
  let failed = 0;
  await Promise.all(
    rows.map(async ({ id }) => {
      try {
        await refundOrder(deps, id);
      } catch (error) {
        failed++;
        console.error(`could not refund order ${id}`, error);
      }
    }),
  );
  return { refunded: rows.length - failed, failed };
}
