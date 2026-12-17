import test from "node:test";
import assert from "node:assert/strict";
import {
  BotEngine,
  TokenBucketLimiter,
  composeMiddleware,
  parseCommand,
  signPayload,
  verifySignature,
} from "../src/index.js";

test("command parser extracts command name, quoted args, and flags", () => {
  const parsed = parseCommand('/deploy production --tag="v2.1.0" --replicas 3 --dry-run');
  assert.equal(parsed.command, "deploy");
  assert.deepEqual(parsed.args, ["production"]);
  assert.deepEqual(parsed.flags, { tag: "v2.1.0", replicas: "3", "dry-run": true });
  assert.equal(parseCommand("plain text"), null);
});

test("middleware pipeline composes in onion order and supports short-circuiting", async () => {
  const order = [];
  const chain = composeMiddleware([
    async (ctx, next) => {
      order.push("m1:before");
      await next();
      order.push("m1:after");
    },
    async (ctx, next) => {
      order.push("m2:before");
      if (!ctx.block) {
        await next();
      }
      order.push("m2:after");
    },
  ]);

  await chain({ block: false }, async () => order.push("handler"));
  assert.deepEqual(order, ["m1:before", "m2:before", "handler", "m2:after", "m1:after"]);
});

test("token bucket rate limiter enforces capacity and refills deterministically", () => {
  let now = 1000;
  const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 1, nowFn: () => now });
  assert.equal(limiter.consume("u1").allowed, true);
  assert.equal(limiter.consume("u1").allowed, true);
  assert.equal(limiter.consume("u1").allowed, false);

  now += 1100;
  assert.equal(limiter.consume("u1").allowed, true);
});

test("HMAC-SHA256 signature verification rejects tampered payloads and wrong secrets", () => {
  const secret = "unit-test-hmac-key";
  const body = JSON.stringify({ senderId: "alice", text: "/ping" });
  const sig = signPayload(body, secret);
  assert.equal(verifySignature(body, sig, secret), true);
  assert.equal(verifySignature(body + " ", sig, secret), false);
  assert.equal(verifySignature(body, sig, "wrong-secret"), false);
});

test("live node:http webhook server verifies signatures, routes commands, and enforces rate limits", async () => {
  const secret = "ephemeral-loopback-key";
  const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 0 });
  const bot = new BotEngine({ rateLimiter: limiter });

  bot.use(async (ctx, next) => {
    ctx.state.trace = "ok";
    await next();
  });
  bot.command("status", async (ctx) => {
    const svc = ctx.command.args[0] || "core";
    ctx.reply(`service=${svc}:healthy`);
  });

  const server = bot.createWebhookServer({ secret, webhookPath: "/webhook" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/webhook`;

  try {
    // 1. Missing / bad signature -> 401
    const badRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bot-signature": "sha256=deadbeef" },
      body: JSON.stringify({ senderId: "user-1", text: "/status api" }),
    });
    assert.equal(badRes.status, 401);

    // 2. Valid signature #1 -> 200 with command reply
    const p1 = JSON.stringify({ senderId: "user-1", text: "/status api" });
    const ok1 = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bot-signature": signPayload(p1, secret) },
      body: p1,
    });
    assert.equal(ok1.status, 200);
    const json1 = await ok1.json();
    assert.deepEqual(json1.replies, ["service=api:healthy"]);

    // 3. Valid signature #2 -> 200, then #3 exceeds capacity=2 -> 429
    const p2 = JSON.stringify({ senderId: "user-1", text: "/status worker" });
    const ok2 = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bot-signature": signPayload(p2, secret) },
      body: p2,
    });
    assert.equal(ok2.status, 200);

    const limited = await fetch(baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bot-signature": signPayload(p2, secret) },
      body: p2,
    });
    assert.equal(limited.status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
