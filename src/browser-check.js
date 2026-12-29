/**
 * Browser-based fallback checker.
 *
 * Some sites refuse plain HTTP clients at the connection level (resets,
 * TLS fingerprinting, JavaScript-only front pages) but serve a real
 * browser. After the fetch pass and its recheck, every site that is still
 * down gets one more try in headless Chromium. The browser can only turn
 * a "down" into an "up"; it never overrides a site the fetch pass found up.
 */

const { isUpStatus, mapPool, config: fetchConfig } = require('./site-check');

const browserConfig = {
  // Sites loaded at the same time, each in its own browser context
  concurrency: parseInt(process.env.BROWSER_CONCURRENCY) || 4,
  timeout: parseInt(process.env.BROWSER_TIMEOUT) || 30000,
};

/**
 * Try to load Playwright. Returns the module or null if unavailable.
 */
function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    return null;
  }
}

/**
 * Load one site in a fresh context. Returns a result row.
 */
async function checkInBrowser(browser, site) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    userAgent: fetchConfig.userAgent,
    locale: 'en-US',
    viewport: { width: 1366, height: 768 },
  });
  const startTime = Date.now();
  try {
    const page = await context.newPage();
    const response = await page.goto(site.url, {
      waitUntil: 'domcontentloaded',
      timeout: browserConfig.timeout,
    });
    const responseTime = Date.now() - startTime;
    const status = response ? response.status() : 0;
    // Playwright joins repeated headers with newlines, which the Headers
    // class rejects; read the plain object instead
    const raw = response ? response.headers() : {};
    const headers = { get: name => raw[name.toLowerCase()] ?? null };
    const isUp = status > 0 && isUpStatus(status, headers);
    let title = '';
    try { title = (await page.title()).slice(0, 60); } catch { /* ignore */ }

    return {
      site_id: site.id,
      status_code: status || null,
      response_time_ms: responseTime,
      is_up: isUp,
      error_message: isUp ? null : `Browser: HTTP ${status}`,
      check_type: 'scheduled',
      _title: title,
    };
  } catch (err) {
    return {
      site_id: site.id,
      status_code: null,
      response_time_ms: Date.now() - startTime,
      is_up: false,
      error_message: `Browser: ${err.message.split('\n')[0]}`.slice(0, 255),
      check_type: 'scheduled',
    };
  } finally {
    try { await context.close(); } catch { /* ignore */ }
  }
}

/**
 * Re-check every site that is still down using a headless browser.
 *
 * @param {Array} fetchResults - Results from the fetch pass (and recheck)
 * @param {Array} sites - Site objects (with id, url, country)
 * @returns {Array} Results, with browser successes replacing failures
 */
async function recheckWithBrowser(fetchResults, sites) {
  const byId = new Map(sites.map(s => [s.id, s]));
  const downSites = fetchResults
    .filter(r => !r.is_up && byId.has(r.site_id))
    .map(r => byId.get(r.site_id));
  if (downSites.length === 0) return fetchResults;

  const pw = loadPlaywright();
  if (!pw) {
    console.log('\n⚠ Playwright not installed — skipping browser checks');
    return fetchResults;
  }

  let browser;
  const replacements = new Map();
  const browserErrors = new Map();
  try {
    console.log(`\nBrowser fallback: launching Chromium for ${downSites.length} sites still down...`);
    // CHROMIUM_PATH: use an already installed Chromium (local testing)
    browser = await pw.chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

    await mapPool(downSites, browserConfig.concurrency, async (site) => {
      const result = await checkInBrowser(browser, site);
      const { _title, ...row } = result;
      const tag = row.is_up ? '✓' : '✗';
      const detail = row.is_up ? `HTTP ${row.status_code}` : row.error_message;
      const titleNote = _title ? ` "${_title}"` : '';
      console.log(`  ${tag} ${site.country} [browser] ${detail}, ${row.response_time_ms}ms${titleNote}`);
      if (row.is_up) replacements.set(site.id, row);
      else browserErrors.set(site.id, row.error_message);
    });

    console.log(`  Browser recovered ${replacements.size} of ${downSites.length}.`);
  } catch (err) {
    console.error(`\n⚠ Browser check failed: ${err.message}`);
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
  }

  return fetchResults.map(r => {
    if (replacements.has(r.site_id)) return replacements.get(r.site_id);
    // Still down: keep the fetch result, noting what the browser saw
    if (browserErrors.has(r.site_id)) {
      return { ...r, error_message: `${r.error_message}; ${browserErrors.get(r.site_id)}`.slice(0, 255) };
    }
    return r;
  });
}

module.exports = { recheckWithBrowser, checkInBrowser, browserConfig };
