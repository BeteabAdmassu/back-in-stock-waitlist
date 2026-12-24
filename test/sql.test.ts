import type { PoolClient } from "pg";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createMissingLinks } from "../src/lib/checkout";
import { TestApp, type Hold } from "./helpers";

// The SQL functions on their own. The interleaving tests hold one transaction open on
// purpose, so they check the locks the same way every time instead of relying on luck.

let app: TestApp;
const clients: PoolClient[] = [];
beforeEach(async () => {
  app = await TestApp.create();
});
afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.query("rollback");
    client.release();
  }
  await app.close();
});

async function openTransaction(): Promise<PoolClient> {
  const client = await app.db.connect();
  clients.push(client);
  await client.query("begin");
  return client;
}

async function releaseWithLinks(units: number): Promise<Hold[]> {
  await app.release(units);
  await createMissingLinks(app.deps);
  return app.holds();
}

const emails = async () => (await app.holds()).map((h) => h.email);

const expireSql = "select expire_session($1, 'checkout.session.expired', $2) as expired";
const expireArgs = (hold: Hold) => [`evt_x_${hold.id}`, hold.stripe_session_id];

const settleSql = `select outcome, order_status from settle_payment(
  $1, 'checkout.session.completed', now(), $2, $3, $4, 5000, 'usd')`;
const settleArgs = (hold: Hold) => [
  `evt_p_${hold.id}`,
  hold.stripe_session_id,
  hold.id,
  `pi_${hold.id}`,
];

/** Resolves once the client's running query is waiting for another transaction's lock. */
async function waitUntilBlocked(client: PoolClient) {
  const { processID } = client as unknown as { processID: number };
  await expect
    .poll(
      async () =>
        (await app.db.query("select cardinality(pg_blocking_pids($1)) as n", [processID])).rows[0].n,
      { timeout: 5000 },
    )
    .toBeGreaterThan(0);
}

test("20 parallel releases of the same total hold 3 units, for the first 3 in line", async () => {
  await app.warmUp();
  await Promise.all(Array.from({ length: 20 }, () => app.release(3)));
  expect(await emails()).toEqual(["u1@example.com", "u2@example.com", "u3@example.com"]);
});

test("stock cannot be set below what is already sold or held", async () => {
  await app.release(3);
  await expect(app.release(2)).rejects.toThrow(/below the 3 units/);
});

test("two expiries at once offer their units to two different people", async () => {
  const [first, second] = await releaseWithLinks(2);
  const a = await openTransaction();
  const b = await openTransaction();

  await a.query(expireSql, expireArgs(first)); // not committed yet
  const pending = b.query(expireSql, expireArgs(second));
  await waitUntilBlocked(b);
  await a.query("commit");
  expect((await pending).rows).toEqual([{ expired: true }]);
  await b.query("commit");

  expect(await emails()).toEqual(["u3@example.com", "u4@example.com"]);
});

test("a duplicate event waits for the first delivery, then does nothing", async () => {
  const [hold] = await releaseWithLinks(1);
  const a = await openTransaction();
  const b = await openTransaction();

  await a.query(settleSql, settleArgs(hold));
  const pending = b.query(settleSql, settleArgs(hold));
  await waitUntilBlocked(b);
  await a.query("commit");
  expect((await pending).rows).toEqual([{ outcome: "duplicate", order_status: "paid" }]);
  await b.query("commit");
  expect(await app.stockSold()).toBe(1);
});

test("a sweep skips a product another transaction is working on", async () => {
  const a = await openTransaction();
  await a.query("select release_stock($1, 3)", [app.productId]);
  const { rows } = await app.db.query("select * from expire_due_holds()"); // must not wait
  expect(rows).toEqual([{ expired: 0, offered: 0 }]);
});

test("joining the waitlist is not blocked while stock is being decided", async () => {
  const a = await openTransaction();
  await a.query("select release_stock($1, 3)", [app.productId]);
  const b = await openTransaction();
  await b.query("set local lock_timeout = '1s'");
  await b.query("insert into waitlist (product_id, email) values ($1, 'new@example.com')", [
    app.productId,
  ]);
});

test("the database itself refuses to oversell", async () => {
  await app.release(3);
  await expect(app.db.query("update products set stock_sold = 4")).rejects.toThrow(/never_oversell/);
});

test("Supabase's public API roles can neither read tables nor call functions", async () => {
  for (const role of ["anon", "authenticated"]) {
    for (const sql of [
      "select * from waitlist",
      "select * from holds",
      "select * from expire_due_holds()",
      `select release_stock('${app.productId}', 100)`,
    ]) {
      const client = await openTransaction();
      await client.query(`set local role ${role}`);
      await expect(client.query(sql)).rejects.toThrow(/permission denied/);
    }
  }
});
