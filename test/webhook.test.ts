import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMissingLinks } from "../src/lib/checkout";
import { handleWebhook } from "../src/lib/webhook";
import { expiredEvent, paidEvent, TestApp, type Hold } from "./helpers";

let app: TestApp;
beforeEach(async () => {
  app = await TestApp.create();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

async function releaseWithLinks(units: number): Promise<Hold[]> {
  await app.release(units);
  await createMissingLinks(app.deps);
  return app.holds();
}

const eventCount = async () =>
  (await app.db.query("select count(*)::int as n from stripe_events")).rows[0].n;

test("invalid, missing and tampered signatures are rejected and change nothing", async () => {
  const [hold] = await releaseWithLinks(1);
  const payload = JSON.stringify(paidEvent(hold));
  const sign = (secret: string) =>
    app.fake.client.webhooks.generateTestHeaderString({ payload, secret });

  const attempts = [
    handleWebhook(app.deps, payload, null),
    handleWebhook(app.deps, payload, "t=1,v1=bad"),
    handleWebhook(app.deps, payload, sign("whsec_wrong")),
    handleWebhook(app.deps, payload.replace("5000", "1"), sign("whsec_test")),
  ];
  expect((await Promise.all(attempts)).map((r) => r.status)).toEqual([400, 400, 400, 400]);
  expect(await eventCount()).toBe(0);
  expect(await app.orders()).toEqual({});
});

test("the same event delivered 20 times in parallel gives exactly 1 order", async () => {
  const [hold] = await releaseWithLinks(3);
  await app.warmUp();
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => app.deliver(paidEvent(hold))),
  );
  expect(responses.every((r) => r.status === 200)).toBe(true);
  expect(await app.orders()).toEqual({ paid: 1 });
  expect(await app.stockSold()).toBe(1);
  expect(app.fake.refunds.size).toBe(0);
});

test("10 parallel payments for 3 units give 3 orders and 7 refunds", async () => {
  // release_stock never over-offers, so create the 10 competing holds directly.
  await app.db.query("update products set stock_total = 3");
  await app.db.query(
    `with people as (update waitlist set status = 'offered' where seq <= 10 returning id)
     insert into holds (product_id, waitlist_id, created_at, expires_at)
     select $1, id, now(), now() + interval '31 minutes' from people`,
    [app.productId],
  );
  await createMissingLinks(app.deps);
  const holds = await app.holds();
  expect(holds).toHaveLength(10);

  await app.warmUp();
  const responses = await Promise.all(holds.map((h) => app.deliver(paidEvent(h))));
  expect(responses.every((r) => r.status === 200)).toBe(true);
  expect(await app.orders()).toEqual({ paid: 3, refunded: 7 });
  expect(await app.stockSold()).toBe(3);
  expect(app.fake.refunds.size).toBe(7);
});

test("paying after the unit was reassigned leads to a refund", async () => {
  const [first] = await releaseWithLinks(1);
  await app.deliver(expiredEvent(first));
  const [second] = await app.holds();
  expect(second.email).toBe("u2@example.com");
  expect(second.checkout_url).toBeTruthy();

  expect((await app.deliver(paidEvent(first))).status).toBe(200);
  expect(await app.orders()).toEqual({ refunded: 1 });
  expect(app.fake.refundKeys).toEqual([first.id]);
  expect((await app.holds("refunded")).map((h) => h.id)).toEqual([first.id]);

  await app.deliver(paidEvent(second));
  expect(await app.orders()).toEqual({ refunded: 1, paid: 1 });
});

test("paying late, before anything noticed the expiry, refunds and offers the unit on", async () => {
  const [first] = await releaseWithLinks(1);
  const late = new Date(first.expires_at.getTime() + 2000);
  await app.deliver(paidEvent(first, {}, late));
  expect(await app.orders()).toEqual({ refunded: 1 });
  const [next] = await app.holds();
  expect(next.email).toBe("u2@example.com");
  expect(next.checkout_url).toBeTruthy();
});

test("a failed refund returns 500 and a redelivery finishes it, once", async () => {
  const [first] = await releaseWithLinks(1);
  await app.deliver(expiredEvent(first));
  app.fake.failNext.refunds = 1;

  expect((await app.deliver(paidEvent(first))).status).toBe(500);
  expect(await app.orders()).toEqual({ refund_pending: 1 });

  await app.warmUp();
  const retries = await Promise.all(
    Array.from({ length: 5 }, () => app.deliver(paidEvent(first))),
  );
  expect(retries.every((r) => r.status === 200)).toBe(true);
  expect(await app.orders()).toEqual({ refunded: 1 });
  expect(app.fake.refunds.size).toBe(1);
});

test("a payment already refunded by hand is recorded, not refunded again", async () => {
  const [first] = await releaseWithLinks(1);
  await app.deliver(expiredEvent(first));
  app.fake.refunds.set(`pi_${first.id}`, { id: "re_manual", status: "succeeded" });
  expect((await app.deliver(paidEvent(first))).status).toBe(200);
  const { rows } = await app.db.query("select status, stripe_refund_id from orders");
  expect(rows).toEqual([{ status: "refunded", stripe_refund_id: "re_manual" }]);
});

test("a database error returns 500, and the retry is processed, not skipped", async () => {
  const [hold] = await releaseWithLinks(1);
  await app.db.query("alter table orders add constraint broken check (false)");
  expect((await app.deliver(paidEvent(hold))).status).toBe(500);
  expect(await eventCount()).toBe(0);
  expect(await app.stockSold()).toBe(0);

  await app.db.query("alter table orders drop constraint broken");
  expect((await app.deliver(paidEvent(hold))).status).toBe(200);
  expect(await app.orders()).toEqual({ paid: 1 });
});

test("the order amount comes from amount_total, never metadata", async () => {
  const [hold] = await releaseWithLinks(1);
  const metadata = { hold_id: hold.id, amount: "1" };
  await app.deliver(paidEvent(hold, { amount_total: 4321, metadata }));
  const { rows } = await app.db.query("select amount from orders");
  expect(Number(rows[0].amount)).toBe(4321);
});

test("an expired session after payment does not undo the order", async () => {
  const [hold] = await releaseWithLinks(1);
  await app.deliver(paidEvent(hold));
  await app.deliver(expiredEvent(hold));
  expect(await app.orders()).toEqual({ paid: 1 });
  expect(await app.holds()).toHaveLength(0);
});

test("unpaid, unrelated and foreign events are acknowledged and create no order", async () => {
  const [hold] = await releaseWithLinks(1);
  const events = [
    paidEvent(hold, { payment_status: "unpaid" }),
    // What `stripe trigger checkout.session.completed` sends: no hold id of ours.
    { ...paidEvent(hold, { id: "cs_other", metadata: {}, payment_intent: null }), id: "evt_a" },
    { ...paidEvent(hold, { id: "cs_other", metadata: { hold_id: "42" } }), id: "evt_b" },
    { ...paidEvent(hold), id: "evt_c", type: "payment_intent.created" },
  ];
  for (const event of events) expect((await app.deliver(event)).status).toBe(200);
  expect(await app.orders()).toEqual({});
  expect(await app.holds()).toHaveLength(1);
});
