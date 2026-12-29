/**
 * Error handling utilities
 *
 * Node's fetch throws `TypeError: fetch failed` and puts the real reason
 * (ECONNRESET, ENOTFOUND, a TLS error...) in error.cause, sometimes nested
 * one level deeper or inside an AggregateError. Look there, not only at
 * error.message.
 */

const RETRYABLE_CODES = [
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
];

/**
 * Collect the codes and messages of an error and its causes.
 */
function errorChain(error) {
  const parts = [];
  const seen = new Set();
  const stack = [error];
  while (stack.length > 0) {
    const e = stack.shift();
    if (!e || typeof e !== 'object' || seen.has(e)) continue;
    seen.add(e);
    parts.push({ code: e.code, message: e.message });
    if (e.cause) stack.push(e.cause);
    if (Array.isArray(e.errors)) stack.push(...e.errors);
  }
  return parts;
}

/**
 * Check if error is retryable (transient network errors)
 */
function isRetryableError(error) {
  return errorChain(error).some(({ code, message }) =>
    RETRYABLE_CODES.some(c => code === c || (typeof message === 'string' && message.includes(c)))
  );
}

/**
 * Format error message for storage (truncate long messages)
 */
function formatError(error) {
  if (!error) return 'Unknown error';
  if (error.name === 'AbortError') {
    return 'Request timeout';
  }
  const chain = errorChain(error);
  const top = error.message || String(error);
  // Add the underlying code or message when the top-level one is generic
  const detail = chain.slice(1).map(p => p.code || p.message).find(Boolean);
  const msg = detail && !top.includes(detail) ? `${top}: ${detail}` : top;
  return msg.substring(0, 255);
}

module.exports = {
  isRetryableError,
  formatError,
};
