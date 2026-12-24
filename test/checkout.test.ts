import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createMissingLinks } from "../src/lib/checkout";
import { assertTestKey } from "../src/lib/deps";
import { TestApp } from "./helpers";

let app: TestApp;
beforeEach(async () => {
  app = await TestApp.create();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});

test("each hold gets its own link, expiring exactly when the hold does", async () => {
  await app.release(3);
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 3, failed: 0 });

  const holds = await app.holds();
  expect(new Set(holds.map((h) => h.checkout_url)).size).toBe(3);
  for (const hold of holds) {
    const sent = app.fake.sessions.get(hold.stripe_session_id)!;
    expect(sent.get("client_reference_id")).toBe(hold.id);
    expect(sent.get("metadata[hold_id]")).toBe(hold.id);
    expect(sent.get("allowed_payment_method_types[0]")).toBe("card");
    expect(sent.get("line_items[0][price_data][unit_amount]")).toBe("5000");
    expect(Number(sent.get("expires_at"))).toBe(Math.floor(hold.expires_at.getTime() / 1000));
  }
});

test("10 parallel runs still create one session per hold", async () => {
  await app.release(3);
  await app.warmUp();
  await Promise.all(Array.from({ length: 10 }, () => createMissingLinks(app.deps)));
  expect(app.fake.sessions.size).toBe(3);
  expect((await app.holds()).every((h) => h.checkout_url)).toBe(true);
});

test("a Stripe failure affects one hold and the next run repairs it", async () => {
  await app.release(3);
  app.fake.failNext.sessions = 1;
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 2, failed: 1 });
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 1, failed: 0 });
  expect(app.fake.sessions.size).toBe(3);
});

test("a session whose hold ended during the Stripe call is closed", async () => {
  await app.release(1);
  app.fake.onSessionCreated = () =>
    app.db.query("update holds set status = 'expired' where status = 'active'");
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 0, failed: 0 });
  expect(app.fake.expired).toEqual(["cs_test_1"]);
});

test("live Stripe keys are refused", () => {
  expect(() => assertTestKey("sk_live_abc")).toThrow(/test mode/);
  expect(assertTestKey("sk_test_abc")).toBe("sk_test_abc");
});
