# js-bot-framework

A lightweight event and webhook bot framework written in Node.js ES modules using only standard `node:http` and `node:crypto`.

The framework connects incoming HTTP webhooks or local events through constant-time HMAC-SHA256 signature verification, per-sender token-bucket rate limiting, Koa-style composable async middleware, and a quoted command/flag parser. Secrets are passed explicitly at server creation or read from `BOT_WEBHOOK_SECRET`, never stored in code.

## Architecture

```text
src/
|-- signature.js    # HMAC-SHA256 signing and timingSafeEqual verification
|-- parser.js       # Quoted slash-command tokenizer and flag extractor
|-- middleware.js   # Re-entrancy-guarded async middleware chain
|-- rateLimiter.js  # Per-key token bucket rate limiter
|-- bot.js          # BotEngine dispatcher and node:http webhook server adapter
`-- cli.js          # Single-shot command dispatch demo
```

## Quick Start

```bash
npm test
node src/cli.js "/ping earth --verbose"
```

## Scope Boundaries

Rate-limiter buckets and command registrations are kept in process memory so local webhook servers start with zero external Redis or platform SDK dependencies.

## License

MIT License. See [LICENSE](LICENSE).
