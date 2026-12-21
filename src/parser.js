const FORBIDDEN_FLAG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Error thrown when a prefixed bot command has invalid quoting, escaping, or flag names.
 */
export class CommandParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "CommandParseError";
  }
}

/**
 * Tokenize a chat command string while preserving quoted and escaped arguments.
 * @param {string} input
 * @returns {string[]}
 */
export function tokenizeArgs(input) {
  if (typeof input !== "string") {
    throw new TypeError("Command input must be a string");
  }
  const tokens = [];
  let current = "";
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= input.length) {
          throw new CommandParseError("Unterminated escape sequence in quoted argument");
        }
        const next = input[i + 1];
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= input.length) {
        throw new CommandParseError("Trailing escape character");
      }
      current += input[i + 1];
      hasToken = true;
      i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote) {
    throw new CommandParseError("Unterminated quoted argument");
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parse a prefixed bot command such as `/deploy prod --force --tag="v1.0"`.
 * Returns null if the message does not start with the configured prefix.
 * @param {string} text
 * @param {string} [prefix="/"]
 */
export function parseCommand(text, prefix = "/") {
  if (typeof text !== "string" || typeof prefix !== "string" || prefix.length === 0) {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const rawBody = trimmed.slice(prefix.length).trim();
  if (!rawBody) {
    return null;
  }

  const tokens = tokenizeArgs(rawBody);
  if (tokens.length === 0 || !tokens[0]) {
    return null;
  }
  const command = tokens[0].toLowerCase();
  const args = [];
  const flags = Object.create(null);
  let endOfOptions = false;

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!endOfOptions && tok === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && tok.startsWith("--") && tok.length > 2) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      const key = eq >= 0 ? body.slice(0, eq) : body;
      if (!key) {
        args.push(tok);
        continue;
      }
      if (FORBIDDEN_FLAG_KEYS.has(key)) {
        throw new CommandParseError(`Forbidden flag name: ${key}`);
      }
      if (eq >= 0) {
        flags[key] = body.slice(eq + 1);
      } else if (i + 1 < tokens.length && !tokens[i + 1].startsWith("--")) {
        flags[key] = tokens[i + 1];
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      args.push(tok);
    }
  }

  return { command, args, flags, raw: trimmed };
}
