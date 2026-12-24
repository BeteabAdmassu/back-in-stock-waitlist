import { AutoRefresh, SubmitButton } from "@/app/live";
import { getOverview } from "@/lib/admin";
import { getDeps } from "@/lib/deps";
import { money, timeUtc } from "@/lib/format";
import { getProduct } from "@/lib/waitlist";
import { login, logout, release } from "./actions";
import { isAdmin } from "./session";

export const dynamic = "force-dynamic";
export const metadata = { title: "Admin", robots: { index: false } };

const NOTICES: Record<string, string> = {
  wrong_password: "Wrong password.",
  released: "Stock released.",
  stale: "Stock had already changed, so nothing was released. Check the numbers and try again.",
  invalid: "Enter a whole number of units between 1 and 1000.",
};

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string }>;
}) {
  const { notice } = await searchParams;
  const message = notice && NOTICES[notice] && (
    <p className={notice === "released" ? "muted" : "alert"} role="status">
      {NOTICES[notice]}
    </p>
  );

  if (!(await isAdmin())) {
    return (
      <div className="card narrow">
        <h1>Admin</h1>
        {message}
        <form action={login}>
          <label htmlFor="password">Password</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
          <SubmitButton>Sign in</SubmitButton>
        </form>
      </div>
    );
  }

  const { db } = getDeps();
  const product = await getProduct(db);
  if (!product) return <p>No product yet. Load supabase/seed.sql to add one.</p>;
  const { counts, holds, waitlist, orders } = await getOverview(db, product.id);
  const free = product.stock_total - product.stock_sold - counts.active_holds;

  return (
    <>
      <AutoRefresh seconds={5} />
      <div className="bar">
        <h1>{product.name}</h1>
        <form action={logout}>
          <button className="quiet">Sign out</button>
        </form>
      </div>
      <dl className="stats">
        <Stat label="Total stock" value={product.stock_total} />
        <Stat label="Sold" value={product.stock_sold} />
        <Stat label="On hold" value={counts.active_holds} />
        <Stat label="Free" value={free} />
        <Stat label="Waiting" value={counts.waiting} />
        <Stat label="Refunds pending" value={counts.refund_pending} />
      </dl>
      {message}
      <form action={release} className="release">
        <div>
          <label htmlFor="units">Units</label>
          <input id="units" name="units" type="number" min={1} max={1000} defaultValue={3} required />
        </div>
        <input type="hidden" name="seenTotal" value={product.stock_total} />
        <SubmitButton>Release units</SubmitButton>
      </form>

      <Table title="Holds" head={["Person", "Status", "Expires", "Payment link"]} empty="No holds yet.">
        {holds.map((h) => (
          <tr key={h.id}>
            <td>{h.email}</td>
            <td>{h.status}</td>
            <td>{timeUtc(h.expires_at)}</td>
            <td>
              {h.status !== "active" ? "–" : h.has_link ? (
                <a href={`/w/${h.waitlist_id}`}>Personal page</a>
              ) : (
                "Being created"
              )}
            </td>
          </tr>
        ))}
      </Table>
      <Table title="Orders" head={["Person", "Amount", "Status"]} empty="No orders yet.">
        {orders.map((o) => (
          <tr key={o.id}>
            <td>{o.email}</td>
            <td>{money(Number(o.amount), o.currency)}</td>
            <td>{o.status.replace("_", " ")}</td>
          </tr>
        ))}
      </Table>
      <Table title="Waitlist (first 200)" head={["Person", "Status", "Joined"]} empty="Nobody yet.">
        {waitlist.map((w) => (
          <tr key={w.id}>
            <td>
              <a href={`/w/${w.id}`}>{w.email}</a>
            </td>
            <td>{w.status}</td>
            <td>{timeUtc(w.joined_at)}</td>
          </tr>
        ))}
      </Table>
    </>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Table(props: {
  title: string;
  head: string[];
  empty: string;
  children: React.ReactNode[];
}) {
  return (
    <section>
      <h2>{props.title}</h2>
      {props.children.length === 0 ? (
        <p className="muted">{props.empty}</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {props.head.map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>{props.children}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
