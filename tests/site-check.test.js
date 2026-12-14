/**
 * Tests for the single-site check, against a local HTTP server.
 */

const http = require('http');
const { isUpStatus, checkSite, mapPool } = require('../src/site-check');
const { isRetryableError, formatError } = require('../src/utils/errors');

let server;
let base;
const hits = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    const n = hits[req.url];
    switch (req.url) {
      case '/ok':
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html>ok</html>');
      case '/no-head':
        // Rejects HEAD, serves GET: used to be marked down
        if (req.method === 'HEAD') { res.writeHead(405); return res.end(); }
        res.writeHead(200); return res.end('ok');
      case '/forbidden':
        res.writeHead(403); return res.end('Access denied');
      case '/challenge':
        res.writeHead(503, { 'cf-mitigated': 'challenge' }); return res.end('Just a moment...');
      case '/not-found':
        res.writeHead(404); return res.end();
      case '/flaky-500':
        res.writeHead(n === 1 ? 502 : 200); return res.end();
      case '/always-500':
        res.writeHead(500); return res.end();
      case '/hang-once':
        if (n === 1) return; // never answer: times out
        res.writeHead(200); return res.end();
      case '/redirect':
        res.writeHead(301, { Location: '/ok' }); return res.end();
      default:
        res.writeHead(404); return res.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
});

const fast = { retryDelay: 10, timeout: 500 };
const site = (path, id = 1) => ({ id, country: 'Testland', url: `${base}${path}` });

describe('isUpStatus', () => {
  test('2xx and 3xx are up', () => {
    expect(isUpStatus(200)).toBe(true);
    expect(isUpStatus(204)).toBe(true);
    expect(isUpStatus(301)).toBe(true);
  });

  test('bot walls and rate limits count as up', () => {
    expect(isUpStatus(401)).toBe(true);
    expect(isUpStatus(403)).toBe(true);
    expect(isUpStatus(429)).toBe(true);
  });

  test('a Cloudflare challenge served as 503 is up, a plain 503 is not', () => {
    expect(isUpStatus(503, new Headers({ 'cf-mitigated': 'challenge' }))).toBe(true);
    expect(isUpStatus(503, new Headers())).toBe(false);
    expect(isUpStatus(503)).toBe(false);
  });

  test('404, 410 and 5xx are down', () => {
    expect(isUpStatus(404)).toBe(false);
    expect(isUpStatus(410)).toBe(false);
    expect(isUpStatus(500)).toBe(false);
    expect(isUpStatus(502)).toBe(false);
  });
});

describe('checkSite', () => {
  test('a normal page is up', async () => {
    const r = await checkSite(site('/ok', 7), fast);
    expect(r).toMatchObject({ site_id: 7, status_code: 200, is_up: true, error_message: null, check_type: 'scheduled' });
    expect(r.response_time_ms).toBeGreaterThanOrEqual(0);
  });

  test('a server that rejects HEAD but serves GET is up', async () => {
    const r = await checkSite(site('/no-head'), fast);
    expect(r.is_up).toBe(true);
    expect(r.status_code).toBe(200);
  });

  test('follows redirects', async () => {
    const r = await checkSite(site('/redirect'), fast);
    expect(r.status_code).toBe(200);
    expect(r.is_up).toBe(true);
  });

  test('403 is up', async () => {
    const r = await checkSite(site('/forbidden'), fast);
    expect(r.is_up).toBe(true);
    expect(r.status_code).toBe(403);
  });

  test('Cloudflare challenge is up', async () => {
    const r = await checkSite(site('/challenge'), fast);
    expect(r.is_up).toBe(true);
  });

  test('404 is down and not retried', async () => {
    hits['/not-found'] = 0;
    const r = await checkSite(site('/not-found'), fast);
    expect(r).toMatchObject({ is_up: false, status_code: 404, error_message: 'HTTP 404' });
    expect(hits['/not-found']).toBe(1);
  });

  test('a brief 5xx is retried and then up', async () => {
    const r = await checkSite(site('/flaky-500'), fast);
    expect(r.is_up).toBe(true);
    expect(hits['/flaky-500']).toBe(2);
  });

  test('a lasting 5xx is down after one retry', async () => {
    const r = await checkSite(site('/always-500'), fast);
    expect(r).toMatchObject({ is_up: false, status_code: 500 });
    expect(hits['/always-500']).toBe(2);
  });

  test('a timeout is retried', async () => {
    const r = await checkSite(site('/hang-once'), fast);
    expect(r.is_up).toBe(true);
    expect(hits['/hang-once']).toBe(2);
  });

  test('a refused connection is retried, then reported with its code', async () => {
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));

    const log = jest.fn();
    const r = await checkSite({ id: 1, country: 'Nowhere', url: `http://127.0.0.1:${port}/` }, { ...fast, log });
    expect(r.is_up).toBe(false);
    expect(r.status_code).toBeNull();
    expect(r.error_message).toContain('ECONNREFUSED');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Retrying'));
  });

  test('uses a browser-like user agent', () => {
    const { config } = require('../src/site-check');
    expect(config.userAgent).toMatch(/^Mozilla\/5\.0 .*Chrome\//);
    expect(config.userAgent).not.toMatch(/bot|monitor/i);
  });
});

describe('fetch error helpers', () => {
  test('a real fetch failure is retryable and keeps its cause', async () => {
    let err;
    try { await fetch('http://nonexistent.invalid/'); } catch (e) { err = e; }
    expect(err.message).toBe('fetch failed');
    expect(isRetryableError(err)).toBe(true);
    expect(formatError(err)).toMatch(/^fetch failed: (ENOTFOUND|EAI_AGAIN)/);
  });

  test('looks inside AggregateError causes', () => {
    const inner = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const err = new TypeError('fetch failed', { cause: new AggregateError([inner], 'all failed') });
    expect(isRetryableError(err)).toBe(true);
  });

  test('TLS errors are not retried but are reported', () => {
    const cause = Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
    const err = new TypeError('fetch failed', { cause });
    expect(isRetryableError(err)).toBe(false);
    expect(formatError(err)).toBe('fetch failed: UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });
});

describe('mapPool', () => {
  test('keeps order and limits concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapPool([5, 1, 4, 2, 3], 2, async (x) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, x * 5));
      inFlight--;
      return x * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  test('handles an empty list', async () => {
    expect(await mapPool([], 4, async x => x)).toEqual([]);
  });
});
