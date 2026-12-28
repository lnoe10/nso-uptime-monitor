/**
 * Every site has exactly one source: either the fetch checker or UptimeRobot.
 */

const fs = require('fs');
const path = require('path');
const { parseCSV } = require('../src/utils/csv');
const { MONITOR_NAME_TO_COUNTRY_CODE, isUp } = require('../src/uptimerobot-sync');
const { UPTIMEROBOT_ONLY_HOSTS } = require('../src/checker');

const sites = parseCSV(fs.readFileSync(path.join(__dirname, '..', 'data', 'nso-sites.csv'), 'utf8'));
const hostByCode = new Map(sites.map(s => [s.country_code, new URL(s.url).hostname]));

test('every UptimeRobot-synced site is skipped by the fetch checker', () => {
  for (const [name, code] of Object.entries(MONITOR_NAME_TO_COUNTRY_CODE)) {
    expect([name, UPTIMEROBOT_ONLY_HOSTS.has(hostByCode.get(code))]).toEqual([name, true]);
  }
});

test('every host the fetch checker skips is synced from UptimeRobot', () => {
  const syncedHosts = new Set(Object.values(MONITOR_NAME_TO_COUNTRY_CODE).map(c => hostByCode.get(c)));
  for (const host of UPTIMEROBOT_ONLY_HOSTS) {
    expect([host, syncedHosts.has(host)]).toEqual([host, true]);
  }
});

test('UptimeRobot status 2 is up, anything else is down', () => {
  expect(isUp(2)).toBe(true);
  for (const s of [0, 1, 8, 9]) expect(isUp(s)).toBe(false);
});
