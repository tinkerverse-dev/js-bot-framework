/**
 * Compose Koa-style async middleware functions `(ctx, next) => Promise<void>`.
 * @param {Array<Function>} stack
 * @returns {Function}
 */
export function composeMiddleware(stack) {
  if (!Array.isArray(stack)) {
    throw new TypeError("Middleware stack must be an array");
  }
  const frozen = [...stack];
  for (const fn of frozen) {
    if (typeof fn !== "function") {
      throw new TypeError("Every middleware entry must be a function");
    }
  }

  return async function dispatchChain(ctx, finalHandler) {
    let lastIndex = -1;
    async function dispatch(idx) {
      if (idx <= lastIndex) {
        throw new Error("next() called multiple times in middleware");
      }
      lastIndex = idx;
      const fn = idx === frozen.length ? finalHandler : frozen[idx];
      if (!fn) {
        return;
      }
      return fn(ctx, () => dispatch(idx + 1));
    }
    return dispatch(0);
  };
}
