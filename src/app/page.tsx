import { redirect } from "next/navigation";
import { getDeps } from "@/lib/deps";
import { money } from "@/lib/format";
import { getProduct, joinWaitlist } from "@/lib/waitlist";
import { SubmitButton } from "./live";

export const dynamic = "force-dynamic";

async function join(formData: FormData) {
  "use server";
  const { db } = getDeps();
  const product = await getProduct(db);
  if (!product) redirect("/");
  const result = await joinWaitlist(db, product.id, String(formData.get("email") ?? ""));
  redirect(result.ok ? `/w/${result.id}` : `/?error=${result.reason}`);
}

const ERRORS: Record<string, string> = {
  invalid: "Please enter a valid email address.",
  already: "That email is already on the waitlist. Use the private link you got when you joined.",
};

export default async function JoinPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const product = await getProduct(getDeps().db);
  if (!product) {
    return <p>No product yet. Load supabase/seed.sql to add one.</p>;
  }
  const { error } = await searchParams;
  return (
    <div className="card narrow">
      <h1>{product.name}</h1>
      <p className="muted">{money(product.price_cents, product.currency)}</p>
      <p>
        Join the waitlist. When it is your turn, we hold one for you for 30 minutes so you can pay.
      </p>
      {error && ERRORS[error] && (
        <p className="alert" role="alert">
          {ERRORS[error]}
        </p>
      )}
      <form action={join}>
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" autoComplete="email" maxLength={254} required />
        <SubmitButton>Join the waitlist</SubmitButton>
      </form>
    </div>
  );
}
