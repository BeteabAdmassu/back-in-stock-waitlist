import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, inject } from "vitest";
import type { Deps } from "../src/lib/deps";
import { handleWebhook } from "../src/lib/webhook";
import { FakeStripe } from "./fake-stripe";

export interface Hold {
  id: string;
  email: string;
  stripe_session_id: string;
  checkout_url: string;
  expires_at: Date;
}

/** One database per test file, emptied before each test. Creating one takes seconds. */
let database: Promise<pg.Pool> | undefined;
afterAll(async () => (await database)?.end());

async function createDatabase(): Promise<pg.Pool> {
  const url = inject("pgUrl");
  const name = `t_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client(`${url}/postgres`);
  await admin.connect();
  // Postgres refuses to copy a template that another test file is copying right now.
  await admin.query("select pg_advisory_lock(1)");
  await admin.query(`create database ${name} template template_app`);
  await admin.end();
  return new pg.Pool({ connectionString: `${url}/${name}`, max: 20, idleTimeoutMillis: 0 });
}

/** One isolated app: an empty database and its own fake Stripe. */
export class TestApp {
  fake = new FakeStripe();
  db!: pg.Pool;
  deps!: Deps;
  productId!: string;

  static async create(people = 50): Promise<TestApp> {
    const app = new TestApp();
    await app.fake.start();
    app.db = await (database ??= createDatabase());
    // Clears everything: the other tables all reference products, except stripe_events.
    await app.db.query("truncate products, stripe_events restart identity cascade");
    app.deps = {
      db: app.db,
      stripe: app.fake.client,
      webhookSecret: "whsec_test",
      cronSecret: "cron_test",
      adminPassword: "admin_test",
      appUrl: "http://app.test",
    };
    const { rows } = await app.db.query(
      "insert into products (name, price_cents) values ('Jacket', 5000) returning id",
    );
    app.productId = rows[0].id;
    await app.db.query(
      `insert into waitlist (product_id, email, joined_at)
       select $1, 'u' || g || '@example.com', now() - interval '1 day' + g * interval '1 minute'
         from generate_series(1, $2::int) g`,
      [app.productId, people],
    );
    return app;
  }

  async close() {
    await this.fake.stop();
  }

  release(units: number) {
    return this.db.query("select release_stock($1, $2)", [this.productId, units]);
  }

  async holds(status = "active"): Promise<Hold[]> {
    const { rows } = await this.db.query(
      `select h.*, w.email from holds h join waitlist w on w.id = h.waitlist_id
        where h.status = $1 order by w.joined_at, h.created_at`,
      [status],
    );
    return rows;
  }

  async orders(): Promise<Record<string, number>> {
    const { rows } = await this.db.query(
      "select status, count(*)::int as n from orders group by status",
    );
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  async stockSold(): Promise<number> {
    return (await this.db.query("select stock_sold from products")).rows[0].stock_sold;
  }

  /** Open every connection first, so parallel deliveries really overlap. */
  async warmUp() {
    await Promise.all(Array.from({ length: 20 }, () => this.db.query("select pg_sleep(0.05)")));
  }

  /** Deliver a correctly signed event through the real signature check. */
  deliver(event: object): Promise<Response> {
    const payload = JSON.stringify(event);
    const signature = this.fake.client.webhooks.generateTestHeaderString({
      payload,
      secret: this.deps.webhookSecret,
    });
    return handleWebhook(this.deps, payload, signature);
  }
}

export function paidEvent(hold: Hold, session: object = {}, createdAt = new Date()) {
  return {
    id: `evt_paid_${hold.id}`,
    object: "event",
    type: "checkout.session.completed",
    created: Math.floor(createdAt.getTime() / 1000),
    data: {
      object: {
        id: hold.stripe_session_id,
        object: "checkout.session",
        payment_status: "paid",
        payment_intent: `pi_${hold.id}`,
        amount_total: 5000,
        currency: "usd",
        client_reference_id: hold.id,
        metadata: { hold_id: hold.id },
        ...session,
      },
    },
  };
}

export function expiredEvent(hold: Hold) {
  return {
    id: `evt_expired_${hold.id}`,
    object: "event",
    type: "checkout.session.expired",
    created: Math.floor(Date.now() / 1000),
    data: { object: { id: hold.stripe_session_id, object: "checkout.session" } },
  };
}
