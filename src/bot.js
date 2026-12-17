import http from "node:http";
import { composeMiddleware } from "./middleware.js";
import { parseCommand } from "./parser.js";
import { TokenBucketLimiter } from "./rateLimiter.js";
import { verifySignature } from "./signature.js";

/**
 * Event-driven bot router with command parsing, middleware pipeline, rate limiting,
 * and an HTTP webhook adapter built directly on node:http.
 */
export class BotEngine {
  /**
   * @param {{ prefix?: string, rateLimiter?: TokenBucketLimiter|null }} [opts]
   */
  constructor({ prefix = "/", rateLimiter = null } = {}) {
    this.prefix = prefix;
    this.rateLimiter = rateLimiter;
    this.middlewares = [];
    this.commands = new Map();
    this.messageHandlers = [];
  }

  use(fn) {
    this.middlewares.push(fn);
    return this;
  }

  command(name, handler) {
    this.commands.set(String(name).toLowerCase(), handler);
    return this;
  }

  onMessage(handler) {
    this.messageHandlers.push(handler);
    return this;
  }

  /**
   * Dispatch an incoming normalized bot event `{ senderId, text, payload }`.
   */
  async handleEvent(event) {
    const sender = String(event?.senderId || "anonymous");
    if (this.rateLimiter) {
      const check = this.rateLimiter.consume(sender, 1);
      if (!check.allowed) {
        return { status: 429, error: "Rate limit exceeded", replies: [] };
      }
    }

    const replies = [];
    const parsed = parseCommand(event?.text || "", this.prefix);
    const ctx = {
      senderId: sender,
      text: event?.text || "",
      payload: event?.payload || {},
      command: parsed,
      state: {},
      replies,
      reply(msg) {
        replies.push(String(msg));
      },
    };

    const runPipeline = composeMiddleware(this.middlewares);
    await runPipeline(ctx, async (c) => {
      if (c.command) {
        const handler = this.commands.get(c.command.command);
        if (handler) {
          await handler(c);
          return;
        }
        c.reply(`Unknown command: ${this.prefix}${c.command.command}`);
        return;
      }
      for (const listener of this.messageHandlers) {
        await listener(c);
      }
    });

    return { status: 200, replies, state: ctx.state };
  }

  /**
   * Create a node:http webhook server enforcing HMAC-SHA256 verification and JSON dispatch.
   * Secret must be supplied explicitly or read from environment at startup.
   */
  createWebhookServer({
    secret = process.env.BOT_WEBHOOK_SECRET || "",
    webhookPath = "/webhook",
    signatureHeader = "x-bot-signature",
  } = {}) {
    if (!secret) {
      throw new Error("Webhook server requires an explicit HMAC signing secret");
    }

    return http.createServer((req, res) => {
      if (req.method !== "POST" || req.url !== webhookPath) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", async () => {
        const rawBody = Buffer.concat(chunks);
        const sigHeader = req.headers[signatureHeader.toLowerCase()];
        if (!verifySignature(rawBody, sigHeader, secret)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid webhook signature" }));
          return;
        }

        let parsedBody;
        try {
          parsedBody = JSON.parse(rawBody.toString("utf-8"));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Malformed JSON body" }));
          return;
        }

        const result = await this.handleEvent(parsedBody);
        res.writeHead(result.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      });
    });
  }
}
