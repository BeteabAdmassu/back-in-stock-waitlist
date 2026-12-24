import type { Pool } from "pg";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { releaseUnits } from "../src/lib/admin";
import { createMissingLinks } from "../src/lib/checkout";
import { handleCron } from "../src/lib/cron";
import { getDeps, type Deps } from "../src/lib/deps";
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

/** The same app, except that queries containing `text` fail. */
function withBrokenQuery(text: string): Deps {
  const db = new Proxy(app.db, {
    get(pool, property) {
      const value = Reflect.get(pool, property);
      if (property !== "query") return typeof value === "function" ? value.bind(pool) : value;
      return (sql: string, args?: unknown[]) =>
        sql.includes(text) ? Promise.reject(new Error("broken query")) : pool.query(sql, args);
    },
  }) as Pool;
  return { ...app.deps, db };
}

test("a refund Stripe reports as failed stays pending and is retried", async () => {
  await app.release(1);
  await createMissingLinks(app.deps);
  const [first] = await app.holds();
  await app.deliver(expiredEvent(first));
  app.fake.refundStatus = "failed";
  expect((await app.deliver(paidEvent(first))).status).toBe(500);
  expect(await app.orders()).toEqual({ refund_pending: 1 });
});

test("the sweep answers 500 when the database is unavailable", async () => {
  const response = await handleCron(withBrokenQuery("expire_due_holds"), "Bearer cron_test");
  expect(response.status).toBe(500);
});

test("a release counts even if its links cannot be created yet", async () => {
  const deps = withBrokenQuery("stripe_session_id is null");
  expect(await releaseUnits(deps, app.productId, 2, 0)).toBe("released");
  expect(await app.holds()).toHaveLength(2);
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 2, failed: 0 });
});

test("a release that fails halfway changes nothing", async () => {
  await app.db.query("alter table holds add constraint broken check (false)");
  try {
    await expect(releaseUnits(app.deps, app.productId, 2, 0)).rejects.toThrow(/broken/);
  } finally {
    await app.db.query("alter table holds drop constraint broken");
  }
  const { rows } = await app.db.query("select stock_total from products");
  expect(rows).toEqual([{ stock_total: 0 }]);
});

test("an expiry still counts if the next person's link cannot be created yet", async () => {
  await app.release(1);
  await createMissingLinks(app.deps);
  const [first] = await app.holds();
  app.deps = withBrokenQuery("stripe_session_id is null");
  expect((await app.deliver(expiredEvent(first))).status).toBe(200);
  expect((await app.holds())[0].email).toBe("u2@example.com");
});

test("an unused session that cannot be closed does not stop the run", async () => {
  await app.release(1);
  app.fake.onSessionCreated = async () => {
    app.fake.sessionState.set("cs_test_1", "expired"); // so closing it is refused
    await app.db.query("update holds set status = 'expired'");
  };
  expect(await createMissingLinks(app.deps)).toEqual({ linked: 0, failed: 0 });
});

test("configuration comes from the environment, once, and must be complete", async () => {
  const store = globalThis as { waitlistDeps?: Deps };
  delete store.waitlistDeps;
  const env = {
    DATABASE_URL: "postgresql://localhost/x",
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_WEBHOOK_SECRET: "whsec_x",
    CRON_SECRET: "c",
    ADMIN_PASSWORD: "a",
    APP_URL: "http://localhost:3000/",
  };
  try {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    for (const name of Object.keys(env)) {
      vi.stubEnv(name, "");
      expect(() => getDeps()).toThrow(name);
      vi.stubEnv(name, env[name as keyof typeof env]);
    }
    const deps = getDeps();
    expect(deps).toMatchObject({ appUrl: "http://localhost:3000", cronSecret: "c" });
    expect(getDeps()).toBe(deps);
    // A dropped idle connection is reported as an event and must not crash the process.
    expect(() => deps.db.emit("error", new Error("gone"), undefined as never)).not.toThrow();
    await deps.db.end();
  } finally {
    vi.unstubAllEnvs();
    delete store.waitlistDeps;
  }
});
