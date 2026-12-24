import { getDeps } from "@/lib/deps";
import { handleWebhook } from "@/lib/webhook";

export async function POST(request: Request): Promise<Response> {
  // The signature covers the exact bytes, so read the body as text, not parsed JSON.
  return handleWebhook(getDeps(), await request.text(), request.headers.get("stripe-signature"));
}
