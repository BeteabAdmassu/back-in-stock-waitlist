"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createSession, releaseUnits, SESSION_SECONDS } from "@/lib/admin";
import { getDeps } from "@/lib/deps";
import { sameSecret } from "@/lib/secret";
import { getProduct } from "@/lib/waitlist";
import { COOKIE, isAdmin } from "./session";

export async function login(formData: FormData) {
  const { adminPassword, appUrl } = getDeps();
  if (!sameSecret(String(formData.get("password") ?? ""), adminPassword)) {
    redirect("/admin?notice=wrong_password");
  }
  (await cookies()).set(COOKIE, createSession(adminPassword), {
    httpOnly: true,
    sameSite: "strict",
    secure: appUrl.startsWith("https:"),
    maxAge: SESSION_SECONDS,
    path: "/admin",
  });
  redirect("/admin");
}

export async function logout() {
  (await cookies()).delete({ name: COOKIE, path: "/admin" });
  redirect("/admin");
}

export async function release(formData: FormData) {
  // Actions are public endpoints: check here, not only on the page that shows the button.
  if (!(await isAdmin())) redirect("/admin");
  const deps = getDeps();
  const product = await getProduct(deps.db);
  if (!product) redirect("/admin");
  const result = await releaseUnits(
    deps,
    product.id,
    Number(formData.get("units")),
    Number(formData.get("seenTotal")),
  );
  redirect(`/admin?notice=${result}`);
}
