import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";

type Reply = { status: number; body: unknown };

/**
 * A local stand-in for the Stripe API, called through the real SDK. It enforces the
 * rules our code depends on: idempotency keys, no second refund of a payment, and the
 * 30 minute minimum session lifetime.
 */
export class FakeStripe {
  sessions = new Map<string, URLSearchParams>();
  /** Sessions start "open"; tests set "paid" to simulate a customer paying. */
  sessionState = new Map<string, "open" | "paid" | "expired">();
  refunds = new Map<string, { id: string; status: string }>(); // by payment intent
  /** Status of refunds created from now on. */
  refundStatus = "succeeded";
  expired: string[] = [];
  refundKeys: string[] = [];
  /** Fail this many upcoming calls to the endpoint with a 500. */
  failNext = { sessions: 0, refunds: 0, retrieve: 0 };
  /** Runs after a session exists at Stripe but before the app hears about it. */
  onSessionCreated: () => Promise<unknown> = async () => {};

  client!: Stripe;
  private server!: Server;
  private replies = new Map<string, { request: string; reply: Reply }>();

  async start() {
    this.server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const key = req.headers["idempotency-key"] as string | undefined;
      const reply = await this.handle(req.method!, req.url!, body, key);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.client = new Stripe("sk_test_fake", {
      host: "127.0.0.1",
      port: (this.server.address() as AddressInfo).port,
      protocol: "http",
      maxNetworkRetries: 0,
      telemetry: false,
    });
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(method: string, url: string, body: string, key?: string): Promise<Reply> {
    const { pathname, searchParams } = new URL(url, "http://fake");
    const request = `${method} ${pathname} ${body}`;
    const params = new URLSearchParams(body);

    if (method === "POST" && pathname === "/v1/checkout/sessions") {
      if (this.failNext.sessions > 0 && this.failNext.sessions--) return failure(500, "api_error");
      const reply = this.idempotent(key, request, () => this.createSession(params));
      await this.onSessionCreated();
      return reply;
    }
    if (method === "POST" && pathname === "/v1/refunds") {
      this.refundKeys.push(key ?? "");
      if (this.failNext.refunds > 0 && this.failNext.refunds--) return failure(500, "api_error");
      return this.idempotent(key, request, () => this.createRefund(params));
    }
    if (method === "GET" && pathname === "/v1/refunds") {
      const refund = this.refunds.get(searchParams.get("payment_intent")!);
      return { status: 200, body: { object: "list", data: refund ? [refund] : [] } };
    }
    const expire = pathname.match(/^\/v1\/checkout\/sessions\/(\w+)\/expire$/);
    const retrieve = pathname.match(/^\/v1\/checkout\/sessions\/(\w+)$/);
    if (method === "GET" && retrieve) {
      if (this.failNext.retrieve > 0 && this.failNext.retrieve--) return failure(500, "api_error");
      return this.showSession(retrieve[1]);
    }
    if (method === "POST" && expire) {
      if (this.sessionState.get(expire[1]) !== "open") return failure(400, "status_transition_invalid");
      this.sessionState.set(expire[1], "expired");
      this.expired.push(expire[1]);
      return { status: 200, body: { id: expire[1], object: "checkout.session" } };
    }
    return failure(404, "resource_missing");
  }

  private idempotent(key: string | undefined, request: string, run: () => Reply): Reply {
    const seen = key ? this.replies.get(key) : undefined;
    if (seen) return seen.request === request ? seen.reply : failure(400, "idempotency_error");
    const reply = run();
    if (key && reply.status < 400) this.replies.set(key, { request, reply });
    return reply;
  }

  private createSession(params: URLSearchParams): Reply {
    // Removed from the API on 2026-09-30: real Stripe answers 400.
    if (params.has("payment_method_types[0]")) return failure(400, "parameter_unknown");
    if (Number(params.get("expires_at")) < Date.now() / 1000 + 30 * 60) {
      return failure(400, "parameter_invalid_integer");
    }
    const id = `cs_test_${this.sessions.size + 1}`;
    this.sessions.set(id, params);
    this.sessionState.set(id, "open");
    return {
      status: 200,
      body: { id, object: "checkout.session", url: `https://checkout.test/${id}` },
    };
  }

  private showSession(id: string): Reply {
    const state = this.sessionState.get(id);
    if (!state) return failure(404, "resource_missing");
    const holdId = this.sessions.get(id)!.get("client_reference_id")!;
    return {
      status: 200,
      body: {
        id,
        object: "checkout.session",
        status: state === "paid" ? "complete" : state,
        payment_status: state === "paid" ? "paid" : "unpaid",
        payment_intent: state === "paid" ? `pi_${holdId}` : null,
        amount_total: 5000,
        currency: "usd",
        metadata: { hold_id: holdId },
      },
    };
  }

  private createRefund(params: URLSearchParams): Reply {
    const paymentIntent = params.get("payment_intent")!;
    if (this.refunds.has(paymentIntent)) return failure(400, "charge_already_refunded");
    const refund = { id: `re_${paymentIntent}`, object: "refund", status: this.refundStatus };
    this.refunds.set(paymentIntent, refund);
    return { status: 200, body: refund };
  }
}

function failure(status: number, code: string): Reply {
  const type = status >= 500 ? "api_error" : "invalid_request_error";
  return { status, body: { error: { type, code, message: `fake ${code}` } } };
}
