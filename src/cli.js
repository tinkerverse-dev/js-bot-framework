#!/usr/bin/env node
import { BotEngine } from "./bot.js";
import { TokenBucketLimiter } from "./rateLimiter.js";

async function main() {
  const input = process.argv.slice(2).join(" ") || "/ping earth --verbose";
  const bot = new BotEngine({ rateLimiter: new TokenBucketLimiter({ capacity: 10 }) });
  bot.use(async (ctx, next) => {
    ctx.state.startedAt = Date.now();
    await next();
  });
  bot.command("ping", async (ctx) => {
    const target = ctx.command.args[0] || "world";
    ctx.reply(`pong:${target}:verbose=${Boolean(ctx.command.flags.verbose)}`);
  });

  const out = await bot.handleEvent({ senderId: "cli-user", text: input });
  console.log(JSON.stringify(out));
  if (out.status >= 400) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
