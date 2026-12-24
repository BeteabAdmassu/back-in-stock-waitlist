import { randomUUID } from "node:crypto";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { login, logout, release } from "../src/app/admin/actions";
import AdminPage from "../src/app/admin/page";
import { GET as cronRoute } from "../src/app/api/cron/sweep/route";
import { POST as webhookRoute } from "../src/app/api/stripe/webhook/route";
import RootLayout from "../src/app/layout";
import JoinPage from "../src/app/page";
import PersonalPage from "../src/app/w/[id]/page";
import type { Deps } from "../src/lib/deps";
import { expiredEvent, paidEvent, TestApp } from "./helpers";

// Pages, form actions and routes against the real database. Only Next's request
// plumbing is replaced: cookies live in a Map, and redirects throw as they do in Next.

const { jar, setCookie } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  return { jar, setCookie: vi.fn((name: string, value: string, _options: object) => jar.set(name, value)) };
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: setCookie,
    delete: ({ name }: { name: string }) => jar.delete(name),
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
  useRouter: () => ({ refresh: () => {} }),
}));

const store = globalThis as { waitlistDeps?: Deps };
let app: TestApp;
beforeEach(async () => {
  app = await TestApp.create(5);
  store.waitlistDeps = app.deps;
  jar.clear();
});
afterEach(async () => {
  delete store.waitlistDeps;
  await app.close();
});

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};
const joinPage = (error?: string) => JoinPage({ searchParams: Promise.resolve({ error }) });
const adminHtml = async (notice?: string) =>
  renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({ notice }) }));
const personalHtml = async (id: string, paid?: string) =>
  renderToStaticMarkup(
    await PersonalPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ paid }) }),
  );
const personOf = async (n: number) =>
  (await app.db.query("select id from waitlist where email = $1", [`u${n}@example.com`])).rows[0]
    .id as string;

/** The action of the first form in a rendered tree, called as a submit would. */
function formAction(node: ReactNode): (data: FormData) => Promise<void> {
  const queue: ReactNode[] = [node];
  while (queue.length > 0) {
    const next = queue.shift();
    if (Array.isArray(next)) queue.push(...next);
    else if (isValidElement(next)) {
      const { type, props } = next as ReactElement<{ action?: never; children?: ReactNode }>;
      if (type === "form" && props.action) return props.action;
      queue.push(props.children);
    }
  }
  throw new Error("no form found");
}

test("joining from the page leads to a private page", async () => {
  const page = await joinPage();
  expect(renderToStaticMarkup(<RootLayout>{page}</RootLayout>)).toContain("$50.00");

  const join = formAction(page);
  await expect(join(form({ email: "new@example.com" }))).rejects.toThrow(/^redirect \/w\/[0-9a-f-]{36}$/);
  await expect(join(form({ email: "new@example.com" }))).rejects.toThrow("redirect /?error=already");
  await expect(join(form({}))).rejects.toThrow("redirect /?error=invalid");

  expect(renderToStaticMarkup(await joinPage("already"))).toContain("already on the waitlist");
  // Only known messages are shown, never text from the address bar.
  expect(renderToStaticMarkup(await joinPage("<b>hello</b>"))).not.toContain("hello");
});

test("without a product, pages explain and actions do nothing", async () => {
  const join = formAction(await joinPage());
  await expect(login(form({ password: "admin_test" }))).rejects.toThrow("redirect /admin");
  await app.db.query("truncate products cascade");
  expect(renderToStaticMarkup(await joinPage())).toContain("No product yet");
  expect(await adminHtml()).toContain("No product yet");
  await expect(join(form({ email: "a@example.com" }))).rejects.toThrow(/^redirect \/$/);
  await expect(release(form({ units: "3", seenTotal: "0" }))).rejects.toThrow(/^redirect \/admin$/);
});

test("admin needs the password, for the page and for the release action itself", async () => {
  await expect(release(form({ units: "3", seenTotal: "0" }))).rejects.toThrow(/^redirect \/admin$/);
  expect(await app.holds()).toHaveLength(0);
  expect(await adminHtml()).not.toContain("u1@example.com");

  await expect(login(form({ password: "wrong" }))).rejects.toThrow("notice=wrong_password");
  await expect(login(form({}))).rejects.toThrow("notice=wrong_password");
  expect(jar.size).toBe(0);
  expect(await adminHtml("wrong_password")).toContain("Wrong password.");

  await expect(login(form({ password: "admin_test" }))).rejects.toThrow(/^redirect \/admin$/);
  expect(setCookie.mock.lastCall![2]).toMatchObject({ httpOnly: true, sameSite: "strict" });
  expect(await adminHtml()).toContain("u1@example.com");

  await expect(logout()).rejects.toThrow("redirect /admin");
  expect(await adminHtml()).not.toContain("u1@example.com");
});

test("the admin page shows holds, orders and links as stock is released", async () => {
  await expect(login(form({ password: "admin_test" }))).rejects.toThrow();
  expect(await adminHtml()).toContain("No holds yet.");

  app.fake.failNext.sessions = 1;
  vi.spyOn(console, "error").mockImplementationOnce(() => {});
  await expect(release(form({ units: "3", seenTotal: "0" }))).rejects.toThrow("notice=released");
  await expect(release(form({ units: "3", seenTotal: "0" }))).rejects.toThrow("notice=stale");
  const html = await adminHtml("released");
  expect(html).toContain("Stock released.");
  expect(html).toContain("Being created");
  expect(html).toContain("Personal page");

  const paid = (await app.holds()).find((h) => h.checkout_url)!;
  await app.deliver(paidEvent(paid));
  expect(await adminHtml()).toMatch(/\$50\.00<\/td><td>paid/);
});

test("the personal page tells each person what is going on", async () => {
  const [first, second, third] = await Promise.all([1, 2, 3].map(personOf));
  expect(await personalHtml(first)).toContain("You are number 1 in line");

  app.fake.failNext.sessions = 2;
  const silent = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(login(form({ password: "admin_test" }))).rejects.toThrow();
  await expect(release(form({ units: "2", seenTotal: "0" }))).rejects.toThrow();
  expect(await personalHtml(first)).toContain("preparing your payment link");

  expect((await cronRoute(cronRequest("cron_test"))).status).toBe(200);
  const [a, b] = await app.holds();
  const offer = await personalHtml(first);
  expect(offer).toContain(`href="${a.checkout_url}"`);
  expect(offer).toContain("Pay $50.00");
  const confirming = await personalHtml(first, "1");
  expect(confirming).toContain("Confirming your payment");
  expect(confirming).not.toContain(a.checkout_url);

  await app.deliver(paidEvent(a));
  expect(await personalHtml(first)).toContain("It is yours");

  await app.deliver(expiredEvent(b));
  expect(await personalHtml(second)).toContain("Your hold has expired");
  app.fake.failNext.refunds = 1;
  await app.deliver(paidEvent(b));
  expect(await personalHtml(second)).toContain("We are refunding you");
  await app.deliver(paidEvent(b));
  expect(await personalHtml(second)).toContain("You have been refunded");

  await app.db.query("update holds set expires_at = now() where status = 'active'");
  const late = await personalHtml(third);
  expect(late).toContain("Time is up");
  expect(late).not.toContain("checkout.test");
  await expect(personalHtml(randomUUID())).rejects.toThrow("not found");
  silent.mockRestore();
});

const cronRequest = (secret: string) =>
  new Request("http://app.test/api/cron/sweep", { headers: { authorization: `Bearer ${secret}` } });

test("the routes pass the secret and the exact signed body through", async () => {
  expect((await cronRoute(cronRequest("wrong"))).status).toBe(401);

  const payload = '{ "id": "evt_1",  "object": "event", "type": "ping", "data": {} }';
  const signature = app.fake.client.webhooks.generateTestHeaderString({
    payload,
    secret: "whsec_test",
  });
  const post = (body: string) =>
    webhookRoute(
      new Request("http://app.test/api/stripe/webhook", {
        method: "POST",
        body,
        headers: { "stripe-signature": signature },
      }),
    );
  expect((await post(payload)).status).toBe(200);
  expect((await post(JSON.stringify(JSON.parse(payload)))).status).toBe(400);
});
