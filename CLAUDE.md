# NSO Uptime Monitor — Claude Project Context

## What This Project Does
Monitors availability of 198 National Statistical Office (NSO) websites worldwide. Checks run hourly via GitHub Actions, results stored in Supabase, displayed on a React dashboard.

## Architecture

### Three-Pass Checking System
1. **Fetch checker** (`src/checker.js`, single-site logic in `src/site-check.js`): runs hourly at minute 0. One GET per site (no HEAD), 20 sites at a time, one retry on network errors, timeouts and 5xx. After a 2 minute pause, every site that failed is checked again; up on either pass counts as up.
2. **Playwright browser fallback** (`src/browser-check.js`): every site still down after the recheck gets one try in headless Chromium (4 at a time). The browser can only turn a down into an up.
3. **UptimeRobot sync** (`src/uptimerobot-sync.js`): runs at minute 30, syncs results for sites that block GitHub's datacenter IPs

### Frontend
- React dashboard (`dashboard/src/App.jsx`)
- Queries `site_status_detailed` Supabase view — picks latest `uptime_checks` row per site by `checked_at DESC`
- 12-week history via `get_weekly_history` RPC with `.limit(3000)` (Supabase `max_rows` set to 3000)

## Key Files
| File | Purpose |
|------|---------|
| `src/checker.js` | Orchestrates all passes, writes to Supabase |
| `src/site-check.js` | Single-site GET check, up/down rule, SSL bypass list |
| `src/browser-check.js` | Playwright browser fallback for sites still down |
| `src/uptimerobot-sync.js` | UptimeRobot API sync |
| `dashboard/src/App.jsx` | React frontend |
| `.github/workflows/uptime-check.yml` | Hourly check workflow (includes Playwright Chromium install + cache) |
| `.github/workflows/uptimerobot-sync.yml` | UptimeRobot sync workflow |
| `data/nso-sites.csv` | Source of truth for site URLs and metadata |
| `scripts/import-sites.js` | Syncs CSV into Supabase `nso_sites` table (`npm run import-sites`) |

## Adding / Updating Countries
1. Edit `data/nso-sites.csv` (source of truth)
2. Run `SUPABASE_URL=xxx SUPABASE_SERVICE_KEY=xxx npm run import-sites` — upserts on URL, safe to run against full CSV
3. The checker reads from the Supabase `nso_sites` table, not the CSV directly

Credentials are in Supabase dashboard under **Settings → API**. You can also store them in a local `.env` file (gitignored, never commit it), but `import-sites` does not auto-load `.env` — pass credentials inline as above.

> **Warning:** The import upserts on `url` after stripping trailing slashes. If you change a URL in the CSV, the old URL row remains in Supabase and must be manually deleted via SQL. Changing a URL without cleaning up the old row creates a duplicate, which will cause the dashboard to show stale history for the old URL alongside the new one. Country names/metadata changes (no URL change) update automatically.

## Important Invariants
- **User agent**: the `NSO-Uptime-Monitor/1.0` string, for fetch and browser. A Chrome user agent was tried (Dec 2026) and lost Seychelles and Sierra Leone without gaining any site. The workflow's `user_agent` input overrides it for testing.
- **Up/down rule** (`isUpStatus` in `src/site-check.js`, used by fetch and browser alike): 2xx, 3xx, 401, 403, 429 and a Cloudflare challenge count as up. Everything else, and any network error, is down.
- **A site should have one source**: if it is in `MONITOR_NAME_TO_COUNTRY_CODE` in `uptimerobot-sync.js`, its hostname should be in `UPTIMEROBOT_ONLY_HOSTS`, otherwise the two jobs overwrite each other's results
- **When adding a site to UptimeRobot-only**: also add its hostname to `UPTIMEROBOT_ONLY_HOSTS` in `checker.js` — prevents fetch checker from overwriting UptimeRobot results at :00
- **`package-lock.json` must be committed** when changing dependencies — `npm ci` in CI requires it to be in sync
- **`gh` CLI is not installed locally** — workflow triggers must be done via GitHub UI

## Browser Fallback
There is no hand-maintained list: any site still down after the fetch pass and its recheck goes to the browser. Set `CHROMIUM_PATH` to use an already installed Chromium when testing locally.

## Dry Runs
`DRY_RUN=true node src/checker.js` (or the workflow's `dry_run` input) checks every site, including UptimeRobot-only ones, writes nothing to Supabase, and saves per-site results to `logs/results-*.json` (uploaded as the run artifact).

## UptimeRobot-Only Sites (skip DB insert in fetch checker)
In `src/checker.js` → `UPTIMEROBOT_ONLY_HOSTS`:
- **Romania** (`insse.ro`) — drops connections from all datacenter IPs; UptimeRobot also fails (likely HEAD vs GET issue — may be fixed by upgrading to UptimeRobot paid plan to enable GET monitoring); has a database note
- **France** (`www.insee.fr`), **India** (`www.mospi.gov.in`), **Niue** (`niuestatistics.nu`): block GitHub Actions IPs
- **Ukraine** (`www.ukrstat.gov.ua`): 0% reachable from GitHub but 83% from UptimeRobot (Nov 14 to Dec 28, 2026)

`tests/sources.test.js` fails if a site is synced from UptimeRobot but not skipped by the fetch checker, or the other way round.

## Angola
Angola (`www.ine.gov.ao`) was listed as blocking all monitoring. It only rejects HEAD requests (HTTP 405). With GET it is up from GitHub's runners, so its database note can be cleared.

## SSL Bypass Sites
In `src/site-check.js` → `SSL_BYPASS_HOSTS` (fetch checker uses `rejectUnauthorized: false`):
Afghanistan, Kenya, Liberia, Mongolia, Mozambique, Russia, Vietnam

Browser check also uses `ignoreHTTPSErrors: true` so SSL issues don't affect browser-checked sites.

## Remaining Genuinely Down Sites (~6)
Iran and others — confirmed actually down, not a monitoring configuration issue.

## Testing
- `npm test`: runs Jest test suite (78 tests); `tests/site-check.test.js` and `tests/pipeline.test.js` run against a local HTTP server
- Playwright is replaced by a fake with `{ virtual: true }` in tests, so no browser is needed
- Tests live in `tests/` directory

## Workflow Timing
- Fetch checker: minute 0 every hour
- UptimeRobot sync: minute 30 every hour
- The timing gap is why `UPTIMEROBOT_ONLY_HOSTS` is necessary — without it, the :00 fetch checker overwrites the :30 UptimeRobot result

## Supabase Notes
- `max_rows` API setting: 3000 (required for 198 sites × 12 weeks history)
- `notes` column on `nso_sites` is purely cosmetic, has no effect on checks
- Sites currently up have had their notes cleared; only genuinely problematic sites have notes
