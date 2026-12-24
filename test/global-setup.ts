import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    pgUrl: string;
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** A real Postgres server, so tests race over real connections and real row locks. */
export default async function setup(project: TestProject) {
  const dir = await mkdtemp(join(tmpdir(), "waitlist-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir: join(dir, "data"),
    user: "postgres",
    password: "test",
    port,
    persistent: false,
    // Throwaway data: skipping disk syncs is much faster and does not affect locking.
    initdbFlags: ["--no-sync"],
    postgresFlags: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();

  const url = `postgresql://postgres:test@127.0.0.1:${port}`;
  const admin = new pg.Client(`${url}/postgres`);
  await admin.connect();
  // Roles that Supabase provides and the migrations refer to.
  await admin.query("create role anon; create role authenticated; create role service_role");
  await admin.query("create database template_app");
  await admin.end();

  const app = new pg.Client(`${url}/template_app`);
  await app.connect();
  // Supabase grants everything new in public to these roles; the migrations must undo it.
  for (const kind of ["tables", "functions"]) {
    await app.query(
      `alter default privileges in schema public
         grant all on ${kind} to anon, authenticated, service_role`,
    );
  }
  const migrations = join(import.meta.dirname, "../supabase/migrations");
  for (const file of (await readdir(migrations)).sort()) {
    await app.query(await readFile(join(migrations, file), "utf8"));
  }
  await app.end();

  project.provide("pgUrl", url);
  return async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  };
}
