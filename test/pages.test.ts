import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSession, getOverview, isValidSession, releaseUnits } from "../src/lib/admin";
import { getPersonalStatus, joinWaitlist } from "../src/lib/waitlist";
import { expiredEvent, paidEvent, TestApp } from "./helpers";

let app: TestApp;
beforeEach(async () => {
  app = await TestApp.create(5);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

const idOf = async (email: string) =>
  (await app.db.query("select id from waitlist where email = $1", [email])).rows[0].id as string;
const stateOf = async (n: number) =>
  getPersonalStatus(app.db, await idOf(`u${n}@example.com`));

test("joining goes to the back of the line, once per email, without leaking the page", async () => {
  const joined = await joinWaitlist(app.db, app.productId, "  New@Example.com ");
  if (!joined.ok) throw new Error(joined.reason);
  expect(await getPersonalStatus(app.db, joined.id)).toMatchObject({
    state: "waiting",
    position: 6,
    email: "new@example.com",
  });
  expect(await joinWaitlist(app.db, app.productId, "NEW@example.com")).toEqual({
    ok: false,
    reason: "already",
  });
  for (const bad of ["", "nope", "a@b", "a b@example.com", `${"x".repeat(250)}@example.com`]) {
    expect(await joinWaitlist(app.db, app.productId, bad)).toEqual({ ok: false, reason: "invalid" });
  }
});

test("the personal page follows one person from offer to purchase, another to refund", async () => {
  await releaseUnits(app.deps, app.productId, 2, 0);
  const [first, second] = await app.holds();
  expect(await stateOf(1)).toMatchObject({ state: "offered", checkoutUrl: first.checkout_url });
  expect(await stateOf(3)).toMatchObject({ state: "waiting", position: 1 });

  await app.deliver(paidEvent(first));
  expect(await stateOf(1)).toMatchObject({ state: "purchased" });

  await app.deliver(expiredEvent(second));
  expect(await stateOf(2)).toMatchObject({ state: "expired" });
  app.fake.failNext.refunds = 1;
  await app.deliver(paidEvent(second));
  expect(await stateOf(2)).toMatchObject({ state: "refunded", done: false });
  await app.deliver(paidEvent(second));
  expect(await stateOf(2)).toMatchObject({ state: "refunded", done: true });
});

test("no payment link is shown before it exists or after the time is up", async () => {
  app.fake.failNext.sessions = 1;
  await releaseUnits(app.deps, app.productId, 1, 0);
  expect(await stateOf(1)).toMatchObject({ state: "preparing" });
  await app.db.query("update holds set checkout_url = 'x', expires_at = now()");
  const status = await stateOf(1);
  expect(status).toMatchObject({ state: "time_up" });
  expect(status).not.toHaveProperty("checkoutUrl");
});

test("unknown and malformed ids find nothing", async () => {
  expect(await getPersonalStatus(app.db, randomUUID())).toBeNull();
  expect(await getPersonalStatus(app.db, "' or 1=1")).toBeNull();
});

test("10 clicks on release from the same page add the units once", async () => {
  await app.warmUp();
  const results = await Promise.all(
    Array.from({ length: 10 }, () => releaseUnits(app.deps, app.productId, 3, 0)),
  );
  expect(results.filter((r) => r === "released")).toHaveLength(1);
  expect(results.filter((r) => r === "stale")).toHaveLength(9);
  expect(await app.holds()).toHaveLength(3);
  expect((await getOverview(app.db, app.productId)).counts).toMatchObject({
    waiting: 2,
    active_holds: 3,
  });

  expect(await releaseUnits(app.deps, app.productId, 1, 3)).toBe("released");
  for (const bad of [0, -1, 1.5, NaN, 1001]) {
    expect(await releaseUnits(app.deps, app.productId, bad, 4)).toBe("invalid");
  }
});

test("admin sessions expire and cannot be forged", () => {
  const token = createSession("pw", 1000);
  expect(isValidSession("pw", token, 1000)).toBe(true);
  expect(isValidSession("other", token, 1000)).toBe(false);
  expect(isValidSession("pw", token, 1000 + 9 * 3600_000)).toBe(false);
  expect(isValidSession("pw", token.replace(/^\d+/, "99999999999999"), 1000)).toBe(false);
  for (const bad of [undefined, "", ".", "123"]) expect(isValidSession("pw", bad)).toBe(false);
});
