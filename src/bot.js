import http from "node:http";
import { composeMiddleware } from "./middleware.js";
import { CommandParseError, parseCommand } from "./parser.js";
import { TokenBucketLimiter } from "./rateLimiter.js";
import { verifySignature } from "./signature.js";

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) {
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

/**
 * Event-driven bot router with command parsing, middleware pipeline, rate limiting,
 * and an HTTP webhook adapter built directly on node:http.
 */
export class BotEngine {
  /**
   * @param {{ prefix?: string, rateLimiter?: TokenBucketLimiter|null }} [opts]
   */
  constructor({ prefix = "/", rateLimiter = null } = {}) {
    if (typeof prefix !== "string" || prefix.length === 0) {
      throw new TypeError("Command prefix must be a non-empty string");
    }
    this.prefix = prefix;
    this.rateLimiter = rateLimiter;
    this.middlewares = [];
    this.commands = new Map();
    this.messageHandlers = [];
  }

  use(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("Middleware must be a function");
    }
    this.middlewares.push(fn);
    return this;
  }

  command(name, handler) {
    const key = String(name || "").trim().toLowerCase();
    if (!key) {
      throw new TypeError("Command name must be non-empty");
    }
    if (typeof handler !== "function") {
      throw new TypeError("Command handler must be a function");
    }
    this.commands.set(key, handler);
    return this;
  }

  onMessage(handler) {
    if (typeof handler !== "function") {
      throw new TypeError("Message handler must be a function");
    }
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

    const rawText = typeof event?.text === "string" ? event.text : "";
    let parsed;
    try {
      parsed = parseCommand(rawText, this.prefix);
    } catch (err) {
      if (err instanceof CommandParseError) {
        return { status: 400, error: err.message, replies: [] };
      }
      throw err;
    }

    const replies = [];
    const ctx = {
      senderId: sender,
      text: rawText,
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
   * Create a node:http webhook server enforcing HMAC-SHA256 verification, body bounds,
   * and JSON dispatch. Secret must be supplied explicitly or read from environment at startup.
   */
  createWebhookServer({
    secret = process.env.BOT_WEBHOOK_SECRET || "",
    webhookPath = "/webhook",
    signatureHeader = "x-bot-signature",
    maxBodyBytes = 64 * 1024,
  } = {}) {
    if (typeof secret !== "string" || secret.length === 0) {
      throw new Error("Webhook server requires an explicit HMAC signing secret");
    }
    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      throw new RangeError("maxBodyBytes must be a positive integer");
    }

    return http.createServer((req, res) => {
      const rawUrl = req.url || "/";
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      let pathname = "/";
      try {
        pathname = new URL(rawUrl, "http://localhost").pathname;
      } catch {
        sendJson(res, 400, { error: "Malformed request URL" });
        return;
      }

      if (pathname !== webhookPath) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" }, { Allow: "POST" });
        return;
      }

      const declaredLength = Number(req.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        sendJson(res, 413, { error: "Payload too large" }, { Connection: "close" });
        req.resume();
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;

      req.on("data", (chunk) => {
        if (tooLarge) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > maxBodyBytes) {
          tooLarge = true;
          chunks.length = 0;
          sendJson(res, 413, { error: "Payload too large" }, { Connection: "close" });
          req.resume();
          return;
        }
        chunks.push(chunk);
      });

      req.on("error", () => {
        sendJson(res, 400, { error: "Request stream error" });
      });

      req.on("end", async () => {
        if (tooLarge || res.writableEnded) {
          return;
        }
        try {
          const rawBody = Buffer.concat(chunks);
          const sigHeader = req.headers[signatureHeader.toLowerCase()];
          if (!verifySignature(rawBody, sigHeader, secret)) {
            sendJson(res, 401, { error: "Invalid webhook signature" });
            return;
          }

          let parsedBody;
          try {
            parsedBody = JSON.parse(rawBody.toString("utf-8"));
          } catch {
            sendJson(res, 400, { error: "Malformed JSON body" });
            return;
          }
          if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
            sendJson(res, 400, { error: "JSON body must be an object" });
            return;
          }

          const result = await this.handleEvent(parsedBody);
          sendJson(res, result.status, result);
        } catch {
          sendJson(res, 500, { error: "Internal server error" });
        }
      });
    });
  }
}
