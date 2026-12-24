// Applies new files from supabase/migrations to a plain Postgres, once each, in order.
// Only for servers without Supabase, whose CLI does this itself.
// SEED_DEMO=1 also loads the demo data if there is no product yet.
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

const folder = new URL("../supabase/", import.meta.url);
const db = new pg.Client(process.env.DATABASE_URL);
await db.connect();
try {
  await db.query("begin");
  await db.query("select pg_advisory_xact_lock(8951001)"); // one migration run at a time
  // Roles that Supabase provides and the migrations refer to.
  for (const role of ["anon", "authenticated", "service_role"]) {
    const { rowCount } = await db.query("select 1 from pg_roles where rolname = $1", [role]);
    if (!rowCount) await db.query(`create role ${role} nologin`);
  }
  await db.query("create schema if not exists deploy");
  await db.query("create table if not exists deploy.migrations (name text primary key)");

  for (const name of (await readdir(new URL("migrations/", folder))).sort()) {
    const { rowCount } = await db.query("select 1 from deploy.migrations where name = $1", [name]);
    if (rowCount) continue;
    await db.query(await readFile(new URL(`migrations/${name}`, folder), "utf8"));
    await db.query("insert into deploy.migrations (name) values ($1)", [name]);
    console.log("applied", name);
  }
  if (process.env.SEED_DEMO === "1") {
    const { rowCount } = await db.query("select 1 from public.products limit 1");
    if (!rowCount) {
      await db.query(await readFile(new URL("seed.sql", folder), "utf8"));
      console.log("loaded demo data");
    }
  }
  await db.query("commit");
  console.log("database is up to date");
} finally {
  await db.end();
}
