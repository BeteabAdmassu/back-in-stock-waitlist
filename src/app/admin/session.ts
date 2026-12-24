import { cookies } from "next/headers";
import { isValidSession } from "@/lib/admin";
import { getDeps } from "@/lib/deps";

export const COOKIE = "admin_session";

// Not in actions.ts: everything exported from a "use server" file is a public endpoint.
export async function isAdmin(): Promise<boolean> {
  return isValidSession(getDeps().adminPassword, (await cookies()).get(COOKIE)?.value);
}
