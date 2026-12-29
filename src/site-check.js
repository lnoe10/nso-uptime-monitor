/**
 * Single-site HTTP check, kept free of database code so it can be tested.
 *
 * One GET per attempt (headers only: the body is cancelled once the status
 * arrives). HEAD is not used: many servers answer HEAD with 405, 404 or 501
 * while serving GET normally, which showed up as false "down" results.
 */

const { Agent } = require('undici');
const { isRetryableError, formatError } = require('./utils/errors');

const config = {
  // Per-attempt request timeout in milliseconds
  checkTimeout: parseInt(process.env.CHECK_TIMEOUT) || 30000,
  // Extra attempts after a transient failure (network error, timeout, 5xx)
  maxRetries: parseInt(process.env.MAX_RETRIES) || 1,
  retryDelay: parseInt(process.env.RETRY_DELAY) || 5000,
  // An honest user agent. Dry runs from GitHub (Dec 2026) found no site
  // that a Chrome user agent reached and this one did not, while Seychelles
  // and Sierra Leone closed the connection on a Chrome user agent. The
  // browser fallback uses it too.
  userAgent: process.env.USER_AGENT ||
    'NSO-Uptime-Monitor/1.0 (https://opendatawatch.com; contact@opendatawatch.com)',
};

const REQUEST_HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

// Hosts that require SSL certificate verification bypass
const SSL_BYPASS_HOSTS = new Set([
  'nsia.gov.af',         // Afghanistan - SSL error + SPA (root URL returns 200)
  'www.knbs.or.ke',      // Kenya - UNABLE_TO_VERIFY_LEAF_SIGNATURE
  'www.lisgis.gov.lr',   // Liberia - ERR_TLS_CERT_ALTNAME_INVALID
  '1212.mn',             // Mongolia - UNABLE_TO_VERIFY_LEAF_SIGNATURE
  'www.ine.gov.mz',      // Mozambique - UNABLE_TO_VERIFY_LEAF_SIGNATURE
  'rosstat.gov.ru',      // Russia - UNABLE_TO_VERIFY_LEAF_SIGNATURE
  'www.nso.gov.vn',      // Vietnam - UNABLE_TO_VERIFY_LEAF_SIGNATURE
]);

// Undici gives up on a TCP connection after 10s by default, separately
// from the request timeout. Distant servers need longer.
const connectTimeout = Math.min(config.checkTimeout, 30000);
const defaultDispatcher = new Agent({ connect: { timeout: connectTimeout } });
const insecureDispatcher = new Agent({
  connect: { timeout: connectTimeout, rejectUnauthorized: false },
});

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function getDispatcher(url) {
  return SSL_BYPASS_HOSTS.has(hostnameOf(url)) ? insecureDispatcher : defaultDispatcher;
}

/**
 * Whether an HTTP status means the site is up.
 *
 * 401, 403 and 429 come from a server that is running but refuses this
 * client (bot protection, rate limiting), so they count as up. So does a
 * Cloudflare challenge, which is sometimes served as 503.
 */
function isUpStatus(status, headers) {
  if (status >= 200 && status < 400) return true;
  if (status === 401 || status === 403 || status === 429) return true;
  const mitigated = headers && typeof headers.get === 'function' ? headers.get('cf-mitigated') : null;
  if (status === 503 && mitigated === 'challenge') return true;
  return false;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * One GET attempt with its own timeout. Resolves to the Response (body
 * already cancelled) or throws.
 */
async function getOnce(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout ?? config.checkTimeout);
  try {
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'User-Agent': config.userAgent, ...REQUEST_HEADERS },
      redirect: 'follow',
      dispatcher: options.dispatcher || getDispatcher(url),
    });
    // Free the connection without downloading the page
    try { await response.body?.cancel(); } catch { /* ignore */ }
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Check a site. Returns a row for uptime_checks.
 */
async function checkSite(site, options = {}) {
  const maxRetries = options.maxRetries ?? config.maxRetries;
  const retryDelay = options.retryDelay ?? config.retryDelay;
  const log = options.log ?? (() => {});

  let attempt = 0;
  for (;;) {
    const startTime = Date.now();
    try {
      const response = await getOnce(site.url, options);
      const responseTime = Date.now() - startTime;
      const isUp = isUpStatus(response.status, response.headers);

      // Server errors are often brief: try again before calling it down
      if (!isUp && response.status >= 500 && attempt < maxRetries) {
        attempt++;
        log(`  ⟳ Retrying ${site.country} after HTTP ${response.status} (${attempt}/${maxRetries})...`);
        await sleep(retryDelay);
        continue;
      }

      return {
        site_id: site.id,
        status_code: response.status,
        response_time_ms: responseTime,
        is_up: isUp,
        error_message: isUp ? null : `HTTP ${response.status}`,
        check_type: 'scheduled',
      };
    } catch (error) {
      const responseTime = Date.now() - startTime;
      const transient = error.name === 'AbortError' || isRetryableError(error);
      if (transient && attempt < maxRetries) {
        attempt++;
        log(`  ⟳ Retrying ${site.country} after ${formatError(error)} (${attempt}/${maxRetries})...`);
        await sleep(retryDelay);
        continue;
      }
      return {
        site_id: site.id,
        status_code: null,
        response_time_ms: responseTime,
        is_up: false,
        error_message: formatError(error),
        check_type: 'scheduled',
      };
    }
  }
}

/**
 * For SSL-bypass sites that are up: see whether the certificate now
 * validates, so the bypass can be removed. Returns true if it does.
 */
async function sslNowValid(url) {
  try {
    await getOnce(url, { timeout: 10000, dispatcher: defaultDispatcher });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run fn over items with at most `concurrency` in flight.
 * Results keep the order of items.
 */
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker);
  await Promise.all(workers);
  return results;
}

function usesSslBypass(url) {
  return SSL_BYPASS_HOSTS.has(hostnameOf(url));
}

module.exports = {
  config,
  usesSslBypass,
  SSL_BYPASS_HOSTS,
  hostnameOf,
  getDispatcher,
  isUpStatus,
  checkSite,
  sslNowValid,
  mapPool,
  sleep,
};
