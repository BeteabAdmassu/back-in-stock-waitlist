import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { createMissingLinks } from "./checkout";
import type { Deps } from "./deps";
import { sameSecret } from "./secret";
import type { Product } from "./waitlist";

export const SESSION_SECONDS = 8 * 60 * 60;

const sign = (password: string, expires: string) =>
  createHmac("sha256", password).update(`admin-session:${expires}`).digest("hex");

/** A signed expiry time. Changing ADMIN_PASSWORD signs everyone out. */
export function createSession(password: string, now = Date.now()): string {
  const expires = String(now + SESSION_SECONDS * 1000);
  return `${expires}.${sign(password, expires)}`;
}

export function isValidSession(
  password: string,
  token: string | undefined,
  now = Date.now(),
): boolean {
  const [expires, signature] = (token ?? "").split(".");
  if (!expires || !signature || !sameSecret(signature, sign(password, expires))) return false;
  return Number(expires) > now;
}

/**
 * Add units and offer them. `seenTotal` is the stock total the admin's page showed: if it
 * has changed since, nothing happens, so a double click or stale tab cannot add twice.
 */
export async function releaseUnits(
  deps: Deps,
  productId: string,
  units: number,
  seenTotal: number,
): Promise<"released" | "stale" | "invalid"> {
  if (!Number.isInteger(units) || units < 1 || units > 1000) return "invalid";
  if (!Number.isInteger(seenTotal)) return "invalid";

  const client = await deps.db.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ stock_total: number }>(
      "select stock_total from public.products where id = $1 for no key update",
      [productId],
    );
    if (rows[0]?.stock_total !== seenTotal) {
      await client.query("rollback");
      return "stale";
    }
    await client.query("select public.release_stock($1, $2)", [productId, seenTotal + units]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  // The release is done. Links that fail here are created by the next cron run.
  try {
    await createMissingLinks(deps);
  } catch (error) {
    console.error("could not create links after release", error);
  }
  return "released";
}

export interface Overview {
  counts: { waiting: number; active_holds: number; paid: number; refund_pending: number };
  holds: {
    id: string;
    waitlist_id: string;
    email: string;
    status: string;
    expires_at: Date;
    has_link: boolean;
  }[];
  waitlist: { id: string; email: string; status: string; joined_at: Date }[];
  orders: { id: string; email: string; amount: string; currency: string; status: string }[];
}

/** Everything the status view shows; the newest 200 holds and orders, the first 200 people. */
export async function getOverview(db: Pool, productId: string): Promise<Overview> {
  const [counts, holds, waitlist, orders] = await Promise.all([
    db.query(
      `select
         (select count(*)::int from public.waitlist
           where product_id = $1 and status = 'waiting') as waiting,
         (select count(*)::int from public.holds
           where product_id = $1 and status = 'active') as active_holds,
         count(*) filter (where o.status = 'paid')::int as paid,
         count(*) filter (where o.status = 'refund_pending')::int as refund_pending
       from public.orders o join public.holds h on h.id = o.hold_id where h.product_id = $1`,
      [productId],
    ),
    db.query(
      `select h.id, h.waitlist_id, w.email, h.status, h.expires_at,
              h.checkout_url is not null as has_link
         from public.holds h join public.waitlist w on w.id = h.waitlist_id
        where h.product_id = $1 order by h.created_at desc, w.joined_at limit 200`,
      [productId],
    ),
    db.query(
      `select id, email, status, joined_at from public.waitlist
        where product_id = $1 order by joined_at, seq limit 200`,
      [productId],
    ),
    db.query(
      `select o.id, w.email, o.amount, o.currency, o.status
         from public.orders o
         join public.holds h on h.id = o.hold_id
         join public.waitlist w on w.id = h.waitlist_id
        where h.product_id = $1 order by o.created_at desc limit 200`,
      [productId],
    ),
  ]);
  return {
    counts: counts.rows[0],
    holds: holds.rows,
    waitlist: waitlist.rows,
    orders: orders.rows,
  };
}
