import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BotEngine,
  CommandParseError,
  TokenBucketLimiter,
  composeMiddleware,
  parseCommand,
  signPayload,
  tokenizeArgs,
  verifySignature,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

function rawHttpRequest(port, { method = "POST", path = "/webhook", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
    });
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

test("command parser handles quoted, escaped, empty-quoted, flags, and -- sentinel", () => {
  const parsed = parseCommand('/deploy production --tag="v2.1.0" --replicas 3 --dry-run');
  assert.equal(parsed.command, "deploy");
  assert.deepEqual(parsed.args, ["production"]);
  assert.equal(Object.getPrototypeOf(parsed.flags), null);
  assert.equal(parsed.flags.toString, undefined);
  assert.equal("toString" in parsed.flags, false);
  assert.deepEqual({ ...parsed.flags }, { tag: "v2.1.0", replicas: "3", "dry-run": true });
  assert.equal(parseCommand("plain text"), null);
  assert.equal(parseCommand("/   "), null);
  assert.equal(parseCommand(123), null);
  assert.equal(parseCommand("/ping", ""), null);

  // Escaped quotes inside double quotes, literal single quotes, unquoted space escape, empty quotes
  const escaped = parseCommand('/say "hello \\"world\\" \\\\ ok" \'raw\\n\' "" two\\ words --offset -5 -- --literal-flag');
  assert.equal(escaped.command, "say");
  assert.deepEqual(escaped.args, ['hello "world" \\ ok', "raw\\n", "", "two words", "--literal-flag"]);
  assert.equal(Object.getPrototypeOf(escaped.flags), null);
  assert.deepEqual({ ...escaped.flags }, { offset: "-5" });

  // Custom prefix and empty flag name treated safely as positional
  const custom = parseCommand("!ALERT --=val", "!");
  assert.equal(custom.command, "alert");
  assert.deepEqual(custom.args, ["--=val"]);

  // Error cases: unterminated quote, trailing escape, prototype-polluting flags
  assert.throws(() => parseCommand('/say "unterminated'), CommandParseError);
  assert.throws(() => parseCommand("/say trailing\\"), CommandParseError);
  assert.throws(() => parseCommand("/say --__proto__=polluted"), CommandParseError);
  assert.throws(() => parseCommand("/say --constructor=bad"), CommandParseError);
  assert.throws(() => tokenizeArgs(null), TypeError);
  assert.equal({}.polluted, undefined);
});

test("middleware pipeline enforces onion order, short-circuiting, error propagation, and immutability", async () => {
  const order = [];
  const stack = [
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
  ];
  const chain = composeMiddleware(stack);
  // Mutating original array after compose must not affect composed chain
  stack.push(async () => order.push("mutated"));

  await chain({ block: false }, async () => order.push("handler"));
  assert.deepEqual(order, ["m1:before", "m2:before", "handler", "m2:after", "m1:after"]);

  // Short-circuiting skips final handler cleanly
  order.length = 0;
  await chain({ block: true }, async () => order.push("handler"));
  assert.deepEqual(order, ["m1:before", "m2:before", "m2:after", "m1:after"]);

  // Upstream middleware catches downstream async/sync errors
  const caught = [];
  const errChain = composeMiddleware([
    async (ctx, next) => {
      try {
        await next();
      } catch (err) {
        caught.push(err.message);
        ctx.recovered = true;
      }
    },
    async () => {
      throw new Error("boom");
    },
  ]);
  const ctx = {};
  await errChain(ctx, async () => {});
  assert.deepEqual(caught, ["boom"]);
  assert.equal(ctx.recovered, true);

  // Uncaught downstream error propagates to caller
  const propChain = composeMiddleware([async (_c, next) => next()]);
  await assert.rejects(
    () => propChain({}, async () => { throw new Error("uncaught"); }),
    /uncaught/
  );

  // Re-entrancy guard rejects calling next() twice
  const doubleNext = composeMiddleware([
    async (_c, next) => {
      await next();
      await next();
    },
  ]);
  await assert.rejects(() => doubleNext({}, async () => {}), /multiple times/);

  // Invalid stack definitions rejected
  assert.throws(() => composeMiddleware("not-array"), TypeError);
  assert.throws(() => composeMiddleware([123]), TypeError);
});

test("token bucket rate limiter enforces burst, deterministic refill, per-key isolation, and validation", () => {
  let now = 1000;
  const limiter = new TokenBucketLimiter({ capacity: 3, refillPerSecond: 1, nowFn: () => now });

  assert.deepEqual(limiter.consume("u1"), { allowed: true, remaining: 2 });
  assert.deepEqual(limiter.consume("u1", 2), { allowed: true, remaining: 0 });
  assert.deepEqual(limiter.consume("u1"), { allowed: false, remaining: 0 });

  // Separate sender bucket is completely isolated
  assert.deepEqual(limiter.consume("u2"), { allowed: true, remaining: 2 });
  // Cost larger than remaining tokens does not drain existing tokens
  assert.deepEqual(limiter.consume("u2", 5), { allowed: false, remaining: 2 });

  // Backward clock jump does not subtract tokens
  now -= 5000;
  assert.deepEqual(limiter.consume("u2"), { allowed: true, remaining: 1 });

  // Forward refill restores u1 deterministically, capped at capacity=3
  now = 1000 + 1500;
  assert.deepEqual(limiter.consume("u1"), { allowed: true, remaining: 0 });
  now += 10_000;
  assert.deepEqual(limiter.consume("u1"), { allowed: true, remaining: 2 });

  limiter.reset("u1");
  assert.deepEqual(limiter.consume("u1"), { allowed: true, remaining: 2 });

  assert.throws(() => new TokenBucketLimiter({ capacity: 0 }), RangeError);
  assert.throws(() => new TokenBucketLimiter({ refillPerSecond: -1 }), RangeError);
  assert.throws(() => limiter.consume("", 1), TypeError);
  assert.throws(() => limiter.consume("u1", 0), RangeError);
});

test("HMAC-SHA256 signature verification enforces timingSafeEqual and strict header format", () => {
  const secret = "unit-test-hmac-key";
  const body = JSON.stringify({ senderId: "alice", text: "/ping" });
  const buf = Buffer.from(body, "utf-8");
  const sig = signPayload(body, secret);

  assert.equal(sig, signPayload(buf, secret));
  assert.equal(verifySignature(body, sig, secret), true);
  assert.equal(verifySignature(buf, sig, secret), true);

  // Reject tampered payload, wrong secret, uppercase hex, wrong prefix, short/long, missing, array
  assert.equal(verifySignature(body + " ", sig, secret), false);
  assert.equal(verifySignature(body, sig, "wrong-secret"), false);
  assert.equal(verifySignature(body, sig.toUpperCase(), secret), false);
  assert.equal(verifySignature(body, sig.replace("sha256=", "sha1="), secret), false);
  assert.equal(verifySignature(body, "sha256=deadbeef", secret), false);
  assert.equal(verifySignature(body, undefined, secret), false);
  assert.equal(verifySignature(body, [sig, sig], secret), false);
  assert.equal(verifySignature(body, sig, ""), false);
  assert.equal(verifySignature(null, sig, secret), false);

  assert.throws(() => signPayload(body, ""), /non-empty/);
  assert.throws(() => signPayload(null, secret), TypeError);
});

test("BotEngine routes commands, unknown commands, plain messages, and malformed command syntax", async () => {
  const bot = new BotEngine();
  bot.command("ECHO", async (ctx) => {
    ctx.reply(ctx.command.args.join("|"));
  });
  bot.onMessage(async (ctx) => {
    ctx.reply(`heard:${ctx.text}`);
  });

  const cmdRes = await bot.handleEvent({ senderId: "u1", text: '/echo "a b" c' });
  assert.equal(cmdRes.status, 200);
  assert.deepEqual(cmdRes.replies, ["a b|c"]);

  const unkRes = await bot.handleEvent({ senderId: "u1", text: "/missing" });
  assert.equal(unkRes.status, 200);
  assert.deepEqual(unkRes.replies, ["Unknown command: /missing"]);

  const msgRes = await bot.handleEvent({ senderId: "u1", text: "hello bot" });
  assert.equal(msgRes.status, 200);
  assert.deepEqual(msgRes.replies, ["heard:hello bot"]);

  const badCmd = await bot.handleEvent({ senderId: "u1", text: '/echo "unterminated' });
  assert.equal(badCmd.status, 400);
  assert.match(badCmd.error, /Unterminated/);
});

test("webhook server rejects missing/malformed/duplicate signatures, oversized bodies, bad JSON, and handler errors", async () => {
  const secret = "ephemeral-security-key";
  const limiter = new TokenBucketLimiter({ capacity: 10, refillPerSecond: 0 });
  const bot = new BotEngine({ rateLimiter: limiter });
  bot.command("ok", async (ctx) => ctx.reply("fine"));
  bot.command("crash", async () => {
    throw new Error("simulated handler failure");
  });

  assert.throws(() => bot.createWebhookServer({ secret: "" }), /HMAC signing secret/);
  assert.throws(() => bot.createWebhookServer({ secret, maxBodyBytes: 0 }), RangeError);

  const server = bot.createWebhookServer({ secret, webhookPath: "/webhook", maxBodyBytes: 256 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/webhook`;

  try {
    // 404 wrong path, 405 wrong method
    const notFound = await fetch(`http://127.0.0.1:${port}/other`, { method: "POST" });
    assert.equal(notFound.status, 404);
    const wrongMethod = await fetch(baseUrl, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "POST");

    // 401 missing, malformed, and duplicate signature headers
    const missingSig = await fetch(baseUrl, { method: "POST", body: "{}" });
    assert.equal(missingSig.status, 401);
    const badSig = await fetch(baseUrl, {
      method: "POST",
      headers: { "x-bot-signature": "sha256=deadbeef" },
      body: "{}",
    });
    assert.equal(badSig.status, 401);
    const validBody = JSON.stringify({ senderId: "u", text: "/ok" });
    const validSig = signPayload(validBody, secret);
    const dupHeaderRes = await rawHttpRequest(port, {
      headers: {
        "Content-Type": "application/json",
        "x-bot-signature": [validSig, validSig],
      },
      body: validBody,
    });
    assert.equal(dupHeaderRes.status, 401);

    // 413 oversized payload (> 256 bytes) rejected before JSON parse
    const hugeBody = JSON.stringify({ senderId: "u", text: "x".repeat(400) });
    const tooLarge = await fetch(baseUrl, {
      method: "POST",
      headers: { "x-bot-signature": signPayload(hugeBody, secret) },
      body: hugeBody,
    });
    assert.equal(tooLarge.status, 413);

    // 400 malformed JSON and non-object JSON (null, array)
    for (const badPayload of ["{not-json", "null", "[1,2,3]"]) {
      const r = await fetch(baseUrl, {
        method: "POST",
        headers: { "x-bot-signature": signPayload(badPayload, secret) },
        body: badPayload,
      });
      assert.equal(r.status, 400);
    }

    // 400 unterminated command quote
    const badQuoteBody = JSON.stringify({ senderId: "u", text: '/ok "oops' });
    const badQuoteRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "x-bot-signature": signPayload(badQuoteBody, secret) },
      body: badQuoteBody,
    });
    assert.equal(badQuoteRes.status, 400);

    // 500 internal error caught cleanly without crashing server
    const crashBody = JSON.stringify({ senderId: "u", text: "/crash" });
    const crashRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "x-bot-signature": signPayload(crashBody, secret) },
      body: crashBody,
    });
    assert.equal(crashRes.status, 500);

    // Server remains healthy after 500
    const healthyRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "x-bot-signature": validSig },
      body: validBody,
    });
    assert.equal(healthyRes.status, 200);
    const data = await healthyRes.json();
    assert.deepEqual(data.replies, ["fine"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("webhook server handles concurrent loopback requests, per-sender rate limits, and graceful shutdown", async () => {
  const secret = "ephemeral-concurrency-key";
  const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 0 });
  const bot = new BotEngine({ rateLimiter: limiter });

  bot.command("status", async (ctx) => {
    const svc = ctx.command.args[0] || "core";
    if (ctx.command.flags.delay) {
      await new Promise((r) => setTimeout(r, Number(ctx.command.flags.delay)));
    }
    ctx.reply(`service=${svc}:healthy`);
  });

  const server = bot.createWebhookServer({ secret, webhookPath: "/webhook" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/webhook`;

  // Send 12 concurrent requests: 4 senders x 3 requests each (capacity=2 -> exactly 2x200 + 1x429 per sender)
  const requests = [];
  for (let s = 0; s < 4; s += 1) {
    for (let i = 0; i < 3; i += 1) {
      const payload = JSON.stringify({ senderId: `sender-${s}`, text: `/status svc-${i}` });
      requests.push(
        fetch(baseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-bot-signature": signPayload(payload, secret) },
          body: payload,
        }).then(async (res) => ({ sender: s, status: res.status, body: await res.json() }))
      );
    }
  }
  const results = await Promise.all(requests);
  for (let s = 0; s < 4; s += 1) {
    const bySender = results.filter((r) => r.sender === s).map((r) => r.status).sort();
    assert.deepEqual(bySender, [200, 200, 429]);
  }

  // Graceful shutdown: start a slow in-flight request, initiate server.close(), verify in-flight finishes 200
  const slowPayload = JSON.stringify({ senderId: "graceful-user", text: "/status slow --delay 60" });
  const inFlight = rawHttpRequest(port, {
    headers: {
      "Content-Type": "application/json",
      Connection: "close",
      "x-bot-signature": signPayload(slowPayload, secret),
    },
    body: slowPayload,
  });

  await new Promise((r) => setTimeout(r, 15));
  const closePromise = new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  server.closeIdleConnections();

  const slowRes = await inFlight;
  assert.equal(slowRes.status, 200);
  assert.deepEqual(JSON.parse(slowRes.text).replies, ["service=slow:healthy"]);
  await closePromise;

  // Post-close connections are rejected
  await assert.rejects(() => rawHttpRequest(port, { body: "{}" }));
});

test("CLI dispatches sample command and prints JSON result", async () => {
  const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const { stdout } = await execFileAsync(process.execPath, [cliPath, "/ping mars --verbose"]);
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.status, 200);
  assert.deepEqual(parsed.replies, ["pong:mars:verbose=true"]);
});

test("rate limiter blocks backward-clock refill exploit and non-finite clocks", () => {
  let now = 10000;
  const lim = new TokenBucketLimiter({ capacity: 5, refillPerSecond: 1, nowFn: () => now });
  assert.deepEqual(lim.consume("u1", 5), { allowed: true, remaining: 0 });
  now = 5000; // Backward NTP jump must not rewind updatedAt
  assert.deepEqual(lim.consume("u1", 1), { allowed: false, remaining: 0 });
  now = 10001; // 1ms after drain must still be denied (no free 5-token refill)
  assert.deepEqual(lim.consume("u1", 1), { allowed: false, remaining: 0 });
  now = 11000; // Genuine 1s forward progress refills 1 token
  assert.deepEqual(lim.consume("u1", 1), { allowed: true, remaining: 0 });

  const badClock = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 1, nowFn: () => Number.NaN });
  assert.throws(() => badClock.consume("u1", 1), RangeError);
});

test("webhook server rejects protocol-relative URLs, chunked/declared oversize bodies, and handles split UTF-8 chunks", async () => {
  const secret = "chunked-security-secret";
  const bot = new BotEngine();
  bot.command("echo", (ctx) => ctx.reply(ctx.command.args.join(" ")));
  const server = bot.createWebhookServer({ secret, webhookPath: "/webhook", maxBodyBytes: 128 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // Protocol-relative URL //evil.com/webhook must return 404, not 200
    const body = JSON.stringify({ senderId: "u1", text: "/echo hi" });
    const protoRel = await rawHttpRequest(port, {
      path: "//evil.com/webhook",
      headers: { "Content-Type": "application/json", "x-bot-signature": signPayload(body, secret) },
      body,
    });
    assert.equal(protoRel.status, 404);

    // Chunked Transfer-Encoding streaming > maxBodyBytes across many small TCP frames returns 413
    const chunkedOversize = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/webhook",
          headers: { "Transfer-Encoding": "chunked", "Content-Type": "application/json" },
        },
        (res) => {
          const bufs = [];
          res.on("data", (c) => bufs.push(c));
          res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(bufs).toString("utf-8") }));
        }
      );
      req.on("error", (err) => {
        if (err.code === "EPIPE" || err.code === "ECONNRESET") {
          return;
        }
        reject(err);
      });
      for (let i = 0; i < 16; i += 1) {
        req.write("a".repeat(24));
      }
      req.end();
    });
    assert.equal(chunkedOversize.status, 413);

    // Multi-byte UTF-8 JSON body split mid-codepoint across TCP chunks verifies HMAC and parses cleanly
    const utf8Body = Buffer.from(JSON.stringify({ senderId: "u2", text: "/echo caf\u00e9" }), "utf-8");
    const utf8Sig = signPayload(utf8Body, secret);
    const splitRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/webhook",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": utf8Body.length,
            "x-bot-signature": utf8Sig,
          },
        },
        (res) => {
          const bufs = [];
          res.on("data", (c) => bufs.push(c));
          res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(bufs).toString("utf-8") }));
        }
      );
      req.on("error", reject);
      const splitAt = utf8Body.indexOf(0xc3) + 1;
      req.write(utf8Body.subarray(0, splitAt));
      setTimeout(() => {
        req.write(utf8Body.subarray(splitAt));
        req.end();
      }, 10);
    });
    assert.equal(splitRes.status, 200);
    assert.deepEqual(JSON.parse(splitRes.text).replies, ["caf\u00e9"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
