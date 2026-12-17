/**
 * Tokenize a chat command string while preserving quoted arguments.
 * @param {string} input
 * @returns {string[]}
 */
export function tokenizeArgs(input) {
  const tokens = [];
  let current = "";
  let quote = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new Error("Unterminated quoted argument");
  }
  if (current.length > 0) {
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
  if (typeof text !== "string") {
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
  const command = tokens[0].toLowerCase();
  const args = [];
  const flags = {};

  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.startsWith("--") && tok.length > 2) {
      const body = tok.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (i + 1 < tokens.length && !tokens[i + 1].startsWith("--")) {
        flags[body] = tokens[i + 1];
        i += 1;
      } else {
        flags[body] = true;
      }
    } else {
      args.push(tok);
    }
  }

  return { command, args, flags, raw: trimmed };
}
