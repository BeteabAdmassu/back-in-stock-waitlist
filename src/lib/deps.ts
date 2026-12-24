import { Pool } from "pg";
import Stripe from "stripe";

/** Everything the payment code needs from outside, so tests can supply their own. */
export interface Deps {
  db: Pool;
  stripe: Stripe;
  webhookSecret: string;
  cronSecret: string;
  adminPassword: string;
  appUrl: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function assertTestKey(key: string): string {
  if (!/^(sk|rk)_test_/.test(key)) {
    throw new Error("STRIPE_SECRET_KEY must be a test mode key (sk_test_ or rk_test_)");
  }
  return key;
}

// On globalThis so dev-server reloads reuse the pool instead of leaking connections.
const store = globalThis as typeof globalThis & { waitlistDeps?: Deps };

export function getDeps(): Deps {
  if (store.waitlistDeps) return store.waitlistDeps;

  const stripe = new Stripe(assertTestKey(requireEnv("STRIPE_SECRET_KEY")), {
    maxNetworkRetries: 2,
    timeout: 10_000,
  });
  const webhookSecret = requireEnv("STRIPE_WEBHOOK_SECRET");
  const cronSecret = requireEnv("CRON_SECRET");
  const adminPassword = requireEnv("ADMIN_PASSWORD");
  const appUrl = requireEnv("APP_URL").replace(/\/$/, "");
  const db = new Pool({ connectionString: requireEnv("DATABASE_URL"), max: 10 });
  // Without a listener, a dropped idle connection would crash the process.
  db.on("error", (error) => console.error("idle database connection failed", error));

  return (store.waitlistDeps = { db, stripe, webhookSecret, cronSecret, adminPassword, appUrl });
}
