import { handleCron } from "@/lib/cron";
import { getDeps } from "@/lib/deps";

// Call every minute with the header "Authorization: Bearer <CRON_SECRET>".
export async function GET(request: Request): Promise<Response> {
  return handleCron(getDeps(), request.headers.get("authorization"));
}

export const POST = GET;
