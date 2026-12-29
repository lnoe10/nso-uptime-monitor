/**
 * Tests for the checker pipeline: first pass, recheck, browser fallback.
 */

const http = require('http');
const { runAllChecks, recheckDownSites } = require('../src/checker');

let server;
let base;
const hits = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1;
    const n = hits[req.url];
    if (req.url === '/up') { res.writeHead(200); return res.end(); }
    // Down on the first pass (both attempts), back for the recheck
    if (req.url === '/blip') { res.writeHead(n <= 2 ? 503 : 200); return res.end(); }
    // Down for any plain HTTP client
    if (req.url === '/browser-only') { res.writeHead(404); return res.end(); }
    res.writeHead(404); return res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
});

beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

const fast = { recheckDelay: 0, concurrency: 3, checkOptions: { retryDelay: 5, timeout: 500 } };

test('recheck recovers a brief outage, browser gets only what is still down', async () => {
  const sites = [
    { id: 1, country: 'A', url: `${base}/up` },
    { id: 2, country: 'B', url: `${base}/blip` },
    { id: 3, country: 'C', url: `${base}/browser-only` },
    { id: 4, country: 'D', url: `${base}/gone` },
  ];
  const browser = jest.fn(async (results) => results.map(r =>
    r.site_id === 3 ? { ...r, is_up: true, status_code: 200, error_message: null } : r
  ));

  const out = await runAllChecks(sites, { ...fast, recheckWithBrowser: browser });

  expect(out.map(r => [r.site_id, r.is_up])).toEqual([[1, true], [2, true], [3, true], [4, false]]);
  // The browser saw the results after the recheck: B already up, C and D down
  const seen = browser.mock.calls[0][0];
  expect(seen.find(r => r.site_id === 2).is_up).toBe(true);
  expect(seen.filter(r => !r.is_up).map(r => r.site_id)).toEqual([3, 4]);
});

test('recheck does nothing when every site is up', async () => {
  const results = [{ site_id: 1, is_up: true }];
  const out = await recheckDownSites(results, [{ id: 1, country: 'A', url: `${base}/up` }], fast);
  expect(out).toBe(results);
});

test('emitAnnotations posts escaped notices on GitHub Actions only', () => {
  const { emitAnnotations } = require('../src/checker');
  const summary = { up: 2, total: 3, downSites: [{ country: 'C', error: 'HTTP 500\n100%' }] };
  const stats = { downFirstPass: 2, downAfterRecheck: 1, downFinal: 1 };

  delete process.env.GITHUB_ACTIONS;
  emitAnnotations(summary, stats);
  expect(console.log).not.toHaveBeenCalled();

  process.env.GITHUB_ACTIONS = 'true';
  try {
    emitAnnotations(summary, stats);
  } finally {
    delete process.env.GITHUB_ACTIONS;
  }
  const out = console.log.mock.calls.map(c => c[0]);
  expect(out).toHaveLength(1);
  expect(out[0]).toBe('::notice title=Uptime summary 1/1::2/3 up. Down after first pass: 2, after recheck: 1, after browser: 1.%0AC: HTTP 500%0A100%25');
});
