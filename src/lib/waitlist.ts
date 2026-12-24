import type { Pool } from "pg";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface Product {
  id: string;
  name: string;
  price_cents: number;
  currency: string;
  stock_total: number;
  stock_sold: number;
}

/** The app sells a single product; the schema allows more. */
export async function getProduct(db: Pool): Promise<Product | null> {
  const { rows } = await db.query<Product>("select * from public.products order by name limit 1");
  return rows[0] ?? null;
}

export type JoinResult = { ok: true; id: string } | { ok: false; reason: "invalid" | "already" };

/**
 * The returned id is the key to that person's private page, so an email that is already
 * listed must not return it: anyone could type someone else's address.
 */
export async function joinWaitlist(
  db: Pool,
  productId: string,
  rawEmail: string,
): Promise<JoinResult> {
  const email = rawEmail.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) return { ok: false, reason: "invalid" };
  const { rows } = await db.query<{ id: string }>(
    `insert into public.waitlist (product_id, email) values ($1, $2)
     on conflict (product_id, email) do nothing returning id`,
    [productId, email],
  );
  return rows[0] ? { ok: true, id: rows[0].id } : { ok: false, reason: "already" };
}

export type PersonalState =
  | { state: "waiting"; position: number }
  | { state: "preparing" }
  | { state: "offered"; checkoutUrl: string; expiresAt: Date }
  | { state: "time_up" } // overdue, but not yet settled with Stripe
  | { state: "expired" }
  | { state: "purchased" }
  | { state: "refunded"; done: boolean };

export type PersonalStatus = PersonalState & {
  email: string;
  product: Pick<Product, "name" | "price_cents" | "currency">;
};

export async function getPersonalStatus(db: Pool, id: string): Promise<PersonalStatus | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await db.query(
    `select w.email, w.status, p.name, p.price_cents, p.currency,
            h.checkout_url, h.expires_at, h.expires_at <= now() as overdue,
            o.status as order_status,
            (select count(*)::int from public.waitlist a
              where a.product_id = w.product_id and a.status = 'waiting'
                and (a.joined_at, a.seq) <= (w.joined_at, w.seq)) as position
       from public.waitlist w
       join public.products p on p.id = w.product_id
       left join lateral (select * from public.holds where waitlist_id = w.id
                           order by created_at desc limit 1) h on true
       left join public.orders o on o.hold_id = h.id
      where w.id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    email: row.email,
    product: { name: row.name, price_cents: row.price_cents, currency: row.currency },
    ...toState(row),
  };
}

function toState(row: {
  status: "waiting" | "offered" | "purchased" | "expired";
  order_status: "paid" | "refund_pending" | "refunded" | null;
  position: number;
  checkout_url: string | null;
  expires_at: Date;
  overdue: boolean;
}): PersonalState {
  if (row.order_status === "refund_pending" || row.order_status === "refunded") {
    return { state: "refunded", done: row.order_status === "refunded" };
  }
  switch (row.status) {
    case "waiting":
      return { state: "waiting", position: row.position };
    case "purchased":
      return { state: "purchased" };
    case "expired":
      return { state: "expired" };
    case "offered":
      if (row.overdue) return { state: "time_up" };
      if (!row.checkout_url) return { state: "preparing" };
      return { state: "offered", checkoutUrl: row.checkout_url, expiresAt: row.expires_at };
  }
}
