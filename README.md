# js-bot-framework

[![CI](https://github.com/tinkerverse-dev/js-bot-framework/actions/workflows/ci.yml/badge.svg)](https://github.com/tinkerverse-dev/js-bot-framework/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A zero-dependency event and webhook bot framework written in Node.js ES modules using only standard `node:http` and `node:crypto`.

Incoming HTTP webhooks or local events pass through bounded body reading, constant-time HMAC-SHA256 verification, per-sender token-bucket rate limiting, Koa-style composable async middleware, and a quoted/escaped slash-command parser. Signing secrets are supplied explicitly at server creation or via `BOT_WEBHOOK_SECRET`, never stored in code.

## Architecture

```text
HTTP POST /webhook (raw bytes)
         |
         v
+---------------------------------------------------+
| bot.js: Path/Method Check (404 / 405)             |
|   -> Bounded Body Accumulator (413 > maxBodyBytes)|
+---------------------------------------------------+
         |
         v
+---------------------------------------------------+
| signature.js: HMAC-SHA256 + timingSafeEqual (401) |
+---------------------------------------------------+
         |  Verified JSON Object (400 if invalid)
         v
+---------------------------------------------------+
| rateLimiter.js: Per-Sender Token Bucket (429)     |
+---------------------------------------------------+
         |
         v
+---------------------------------------------------+
| parser.js: Quoted/Escaped Args, Flags & '--' (400)|
+---------------------------------------------------+
         |
         v
+---------------------------------------------------+
| middleware.js: Onion Async Stack (try/catch, 500) |
|   -> Command Handler or onMessage() Listener      |
+---------------------------------------------------+
         |
         v
JSON Response { status, replies, state }
```

```text
src/
|-- signature.js    # Strict HMAC-SHA256 signing and timingSafeEqual verification
|-- parser.js       # Quoted/escaped tokenizer, '--' sentinel, prototype-safe flag parser
|-- middleware.js   # Snapshot-safe, re-entrancy-guarded async middleware composition
|-- rateLimiter.js  # Per-key token bucket rate limiter with injectable clock
|-- bot.js          # BotEngine dispatcher and bounded node:http webhook server adapter
|-- index.js        # Public ES module exports
`-- cli.js          # Single-shot command dispatch demo
```

## Quick Start

```bash
npm test
node src/cli.js "/ping earth --verbose"
```

Sample CLI output:

```json
{"status":200,"replies":["pong:earth:verbose=true"],"state":{"startedAt":1700000000000}}
```

## Design Trade-Offs and Scope

- **Zero external npm dependencies**: Building directly on `node:http`, `node:crypto`, and `node:test` keeps the supply chain empty while exercising real loopback HTTP, concurrency, and graceful shutdown semantics.
- **Security-first webhook boundaries**: Raw request bytes are capped (`maxBodyBytes`, default 64 KiB) and HMAC-verified before `JSON.parse` runs, duplicate signature headers are rejected, prototype-polluting flag keys (`__proto__`, `constructor`, `prototype`) raise `CommandParseError` (`400`), and uncaught handler exceptions return JSON `500` without crashing the process.
- **In-memory state**: Rate-limiter buckets and command registrations live in process memory rather than an external Redis store, keeping local development and CI tests deterministic and self-contained.

## License

MIT License. See [LICENSE](LICENSE).
