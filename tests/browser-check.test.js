/**
 * Tests for browser-check module, with a fake Playwright.
 * { virtual: true } allows mocking playwright even where it isn't installed.
 */

// Per-URL behavior of the fake browser: { status } or { error }
let mockBehavior = {};
let mockAvailable = true;
let mockLaunches = 0;
let mockClosedContexts = 0;

jest.mock('playwright', () => ({
  get chromium() {
    if (!mockAvailable) throw new Error('not installed');
    return {
      launch: async () => {
        mockLaunches++;
        return {
          newContext: async () => ({
            newPage: async () => ({
              goto: async (url) => {
                const b = mockBehavior[url] || { status: 200 };
                if (b.error) throw new Error(b.error);
                return { status: () => b.status, headers: () => b.headers || {} };
              },
              title: async () => 'Test page',
            }),
            close: async () => { mockClosedContexts++; },
          }),
          close: async () => {},
        };
      },
    };
  },
}), { virtual: true });

const { recheckWithBrowser } = require('../src/browser-check');

const sites = [
  { id: 1, url: 'https://up.example', country: 'Upland' },
  { id: 2, url: 'https://blocked.example', country: 'Blockland' },
  { id: 3, url: 'https://dead.example', country: 'Deadland' },
  { id: 4, url: 'https://walled.example', country: 'Wall-land' },
];

const row = (site_id, is_up, extra = {}) => ({
  site_id, is_up, status_code: is_up ? 200 : null, response_time_ms: 100,
  error_message: is_up ? null : 'fetch failed: ECONNRESET', check_type: 'scheduled', ...extra,
});

beforeEach(() => {
  mockBehavior = {};
  mockAvailable = true;
  mockLaunches = 0;
  mockClosedContexts = 0;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

test('does not launch a browser when nothing is down', async () => {
  const input = [row(1, true), row(2, true)];
  const out = await recheckWithBrowser(input, sites);
  expect(out).toEqual(input);
  expect(mockLaunches).toBe(0);
});

test('a down site that loads in the browser becomes up', async () => {
  mockBehavior['https://blocked.example'] = { status: 200 };
  const out = await recheckWithBrowser([row(1, true), row(2, false)], sites);
  expect(out[1]).toMatchObject({ site_id: 2, is_up: true, status_code: 200, error_message: null });
  expect(out[1]).not.toHaveProperty('_title');
});

test('a site that fails in the browser too keeps its fetch result, with both errors', async () => {
  mockBehavior['https://dead.example'] = { error: 'net::ERR_CONNECTION_TIMED_OUT' };
  const input = [row(3, false)];
  const out = await recheckWithBrowser(input, sites);
  expect(out[0]).toEqual({ ...input[0], error_message: 'fetch failed: ECONNRESET; Browser: net::ERR_CONNECTION_TIMED_OUT' });
});

test('the browser uses the same up rule as fetch (403 is up, 404 is down)', async () => {
  mockBehavior['https://walled.example'] = { status: 403 };
  mockBehavior['https://dead.example'] = { status: 404 };
  const out = await recheckWithBrowser([row(4, false), row(3, false)], sites);
  expect(out[0].is_up).toBe(true);
  expect(out[1].is_up).toBe(false);
});

test('copes with header values Playwright joined with newlines', async () => {
  mockBehavior['https://blocked.example'] = {
    status: 200,
    headers: { link: '<https://a.example/>; rel="x"\n<https://b.example/>; rel="y"', 'set-cookie': 'a=1\nb=2' },
  };
  const out = await recheckWithBrowser([row(2, false)], sites);
  expect(out[0]).toMatchObject({ is_up: true, status_code: 200 });
});

test('a Cloudflare challenge in the browser counts as up', async () => {
  mockBehavior['https://walled.example'] = { status: 503, headers: { 'cf-mitigated': 'challenge' } };
  const out = await recheckWithBrowser([row(4, false)], sites);
  expect(out[0].is_up).toBe(true);
});

test('never overrides a site the fetch pass found up', async () => {
  mockBehavior['https://up.example'] = { error: 'boom' };
  const input = [row(1, true)];
  const out = await recheckWithBrowser(input, sites);
  expect(out).toEqual(input);
});

test('closes every context it opens', async () => {
  const out = await recheckWithBrowser([row(2, false), row(3, false), row(4, false)], sites);
  expect(out.every(r => r.is_up)).toBe(true);
  expect(mockClosedContexts).toBe(3);
});

test('ignores results for unknown sites', async () => {
  const input = [row(99, false)];
  const out = await recheckWithBrowser(input, sites);
  expect(out).toEqual(input);
  expect(mockLaunches).toBe(0);
});

test('returns results unchanged when Playwright is unavailable', async () => {
  mockAvailable = false;
  const input = [row(2, false)];
  const out = await recheckWithBrowser(input, sites);
  expect(out).toEqual(input);
});
