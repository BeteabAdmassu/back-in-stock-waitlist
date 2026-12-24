import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMissingLinks } from "../src/lib/checkout";
import { handleCron, sweep } from "../src/lib/cron";
import { expiredEvent, paidEvent, TestApp, type Hold } from "./helpers";

let app: TestApp;
let start: number;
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
  const holds = await app.holds();
  start = holds[0].expires_at.getTime() - 31 * 60_000;
  return holds;
}

/** The fake clock: a moment this many minutes after the release. */
const minutes = (n: number) => new Date(start + n * 60_000);
const emails = async () => (await app.holds()).map((h) => h.email);

test("only the right secret is accepted", async () => {
  for (const header of [null, "", "Bearer ", "Bearer wrong", "cron_test"]) {
    expect((await handleCron(app.deps, header)).status).toBe(401);
  }
  expect((await handleCron(app.deps, "Bearer cron_test")).status).toBe(200);
});

test("an unpaid hold expires after its 30 minutes and the next person is offered", async () => {
  const [first] = await releaseWithLinks(1);

  expect(await sweep(app.deps, minutes(30))).toMatchObject({ expired: 0, offered: 0 });
  expect(await emails()).toEqual(["u1@example.com"]);

  expect(await sweep(app.deps, minutes(31))).toMatchObject({ expired: 1, offered: 1, linked: 1 });
  const [next] = await app.holds();
  expect(next.email).toBe("u2@example.com");
  expect(next.checkout_url).toBeTruthy();
  expect(next.expires_at).toEqual(minutes(62));
  // The first person's link is dead at Stripe too.
  expect(app.fake.expired).toEqual([first.stripe_session_id]);
});

test("10 sweeps at once expire and offer each unit once", async () => {
  await releaseWithLinks(3);
  await app.warmUp();
  const at = minutes(31);
  await Promise.all(Array.from({ length: 10 }, () => sweep(app.deps, at)));
  await sweep(app.deps, at); // whatever the overlapping runs skipped
  expect(await emails()).toEqual(["u4@example.com", "u5@example.com", "u6@example.com"]);
  expect(await app.holds("expired")).toHaveLength(3);
  expect(app.fake.sessions.size).toBe(6);
});

test("someone who paid in time keeps the unit even if the webhook is late", async () => {
  const [hold] = await releaseWithLinks(1);
  app.fake.sessionState.set(hold.stripe_session_id, "paid");

  expect(await sweep(app.deps, minutes(32))).toMatchObject({ recovered: 1, expired: 0 });
  expect(await app.orders()).toEqual({ paid: 1 });

  expect((await app.deliver(paidEvent(hold))).status).toBe(200);
  expect(await app.orders()).toEqual({ paid: 1 });
  expect(await app.stockSold()).toBe(1);
  expect(app.fake.refunds.size).toBe(0);
});

test("if Stripe cannot confirm, the hold is kept until the next run", async () => {
  await releaseWithLinks(2);
  app.fake.failNext.retrieve = 1;
  expect(await sweep(app.deps, minutes(31))).toMatchObject({ expired: 1, failed: 1 });
  expect(await sweep(app.deps, minutes(32))).toMatchObject({ expired: 1, failed: 0 });
});

test("a session Stripe does not know cannot block the line", async () => {
  await releaseWithLinks(1);
  app.fake.sessionState.clear();
  expect(await sweep(app.deps, minutes(31))).toMatchObject({ expired: 1, offered: 1, failed: 0 });
});

test("a missing link is created by the next run", async () => {
  await app.release(3);
  app.fake.failNext.sessions = 3;
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 0, failed: 3 });
  expect(await sweep(app.deps)).toMatchObject({ linked: 3, failed: 0 });
});

test("someone who never got a link keeps their place and gets a fresh hold", async () => {
  await app.release(1);
  const [stuck] = await app.holds();
  const later = new Date(stuck.expires_at.getTime() - 29 * 60_000); // 2 minutes after release
  expect(await sweep(app.deps, later)).toMatchObject({ expired: 1, offered: 1, linked: 1 });
  const [fresh] = await app.holds();
  expect(fresh.email).toBe("u1@example.com");
  expect(fresh.id).not.toBe(stuck.id);
});

test("a refund that failed is finished by the next run", async () => {
  const [first] = await releaseWithLinks(1);
  await app.deliver(expiredEvent(first));
  app.fake.failNext.refunds = 2;
  await app.deliver(paidEvent(first));

  const failing = await handleCron(app.deps, "Bearer cron_test");
  expect(failing.status).toBe(500);
  expect(await app.orders()).toEqual({ refund_pending: 1 });
  expect(await sweep(app.deps)).toMatchObject({ refunded: 1, failed: 0 });
  expect(await app.orders()).toEqual({ refunded: 1 });
  expect(app.fake.refunds.size).toBe(1);
});

test("payments, expiry webhooks and sweeps racing never oversell or lose money", async () => {
  await releaseWithLinks(3);
  await app.warmUp();
  for (let round = 1; round <= 5; round++) {
    const holds = await app.holds();
    if (holds.length === 0) break;
    const at = new Date(Math.max(...holds.map((h) => h.expires_at.getTime())));
    // One customer per round pays at the last second; the others let it lapse.
    const payer = holds[0];
    app.fake.sessionState.set(payer.stripe_session_id, "paid");
    await Promise.all([
      app.deliver(paidEvent(payer, {}, at)),
      sweep(app.deps, at),
      ...holds.slice(1).map((h) => app.deliver(expiredEvent(h))),
      sweep(app.deps, at),
      app.deliver(paidEvent(payer, {}, at)),
    ]);
    await sweep(app.deps, at);
    const sold = await app.stockSold();
    expect(sold).toBe(Math.min(round, 3));
    expect(sold + (await app.holds()).length).toBe(3);
  }
  expect(await app.orders()).toEqual({ paid: 3 });
  expect(app.fake.refunds.size).toBe(0);
});
