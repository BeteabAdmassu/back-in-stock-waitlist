import { notFound } from "next/navigation";
import { AutoRefresh, Countdown } from "@/app/live";
import { getDeps } from "@/lib/deps";
import { money } from "@/lib/format";
import { getPersonalStatus, type PersonalStatus } from "@/lib/waitlist";

export const dynamic = "force-dynamic";
export const metadata = { title: "Your place in line", robots: { index: false } };

export default async function PersonalPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ paid?: string }>;
}) {
  const status = await getPersonalStatus(getDeps().db, (await params).id);
  if (!status) notFound();
  const justPaid = (await searchParams).paid === "1";
  return (
    <div className="card narrow">
      <p className="muted">
        {status.product.name} · {status.email}
      </p>
      <Message status={status} justPaid={justPaid} />
      <AutoRefresh seconds={5} />
    </div>
  );
}

function Message({ status, justPaid }: { status: PersonalStatus; justPaid: boolean }) {
  const { product } = status;
  switch (status.state) {
    case "waiting":
      return (
        <>
          <h1>You are number {status.position} in line</h1>
          <p>
            Bookmark this page. It is private to you, and your payment link will appear here when it
            is your turn. We do not send emails.
          </p>
        </>
      );
    case "preparing":
      return (
        <>
          <h1>It is your turn</h1>
          <p>We are preparing your payment link. It will appear here in a moment.</p>
        </>
      );
    case "offered":
    case "time_up":
      if (justPaid) {
        return (
          <>
            <h1>Confirming your payment</h1>
            <p>This page will update shortly. You do not need to pay again.</p>
          </>
        );
      }
      if (status.state === "time_up") {
        return (
          <>
            <h1>Time is up</h1>
            <p>Your hold has ended. If you have just paid, this page will update shortly.</p>
          </>
        );
      }
      return (
        <>
          <h1>It is your turn</h1>
          <p>We are holding one {product.name} for you. Pay before the time runs out:</p>
          <p>
            <Countdown until={status.expiresAt.toISOString()} />
          </p>
          <a className="button" href={status.checkoutUrl}>
            Pay {money(product.price_cents, product.currency)}
          </a>
        </>
      );
    case "purchased":
      return (
        <>
          <h1>It is yours</h1>
          <p>Your payment went through and your {product.name} is reserved.</p>
        </>
      );
    case "expired":
      return (
        <>
          <h1>Your hold has expired</h1>
          <p>It was not paid in time, so it went to the next person. You were not charged.</p>
        </>
      );
    case "refunded":
      return (
        <>
          <h1>{status.done ? "You have been refunded" : "We are refunding you"}</h1>
          <p>
            Your payment arrived after your hold ended, so you did not get the {product.name}. The
            full amount goes back to your card.
          </p>
        </>
      );
  }
}
