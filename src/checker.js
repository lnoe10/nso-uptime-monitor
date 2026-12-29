/**
 * NSO Uptime Checker
 * 
 * This script checks the availability of all NSO websites and stores
 * the results in Supabase. Run via GitHub Actions or manually.
 * 
 * Usage:
 *   SUPABASE_URL=xxx SUPABASE_SERVICE_KEY=xxx node src/checker.js
 */

const fs = require('fs');
const path = require('path');
const {
  SSL_BYPASS_HOSTS, hostnameOf, usesSslBypass, checkSite, sslNowValid, mapPool, sleep,
} = require('./site-check');
const { recheckWithBrowser } = require('./browser-check');

// Configuration
const config = {
  // Number of sites checked at the same time
  concurrency: parseInt(process.env.BATCH_SIZE) || 20,
  // Wait before rechecking sites that failed the first pass (ms)
  recheckDelay: process.env.RECHECK_DELAY !== undefined ? parseInt(process.env.RECHECK_DELAY) : 120000,
};

// Hosts monitored exclusively by UptimeRobot — skip DB insert to avoid overwriting their results
const UPTIMEROBOT_ONLY_HOSTS = new Set([
  'insse.ro',    // Romania - drops connections from GitHub's IP range
  'www.insee.fr',    // France - blocks GitHub Actions IPs
  'www.mospi.gov.in',    // India - blocks GitHub Actions IPs
  'niuestatistics.nu',   // Niue - blocks GitHub Actions IPs
  'www.ukrstat.gov.ua',  // Ukraine - never reached from GitHub; UptimeRobot reaches it
]);

// Dry run: run every check but write nothing to the database
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';

// Logs directory (created when needed)
const logsDir = path.join(__dirname, '..', 'logs');

function logResult(site, result, label = '') {
  const status = result.is_up ? '✓' : '✗';
  const time = result.response_time_ms != null ? `${result.response_time_ms}ms` : 'N/A';
  const code = result.status_code != null ? ` HTTP ${result.status_code}` : '';
  const err = result.is_up ? '' : ` (${result.error_message})`;
  const sslTag = usesSslBypass(site.url) ? ' [SSL bypass]' : '';
  console.log(`  ${status} ${site.country}${label}${code} ${time}${err}${sslTag}`);
}

/**
 * First pass: check every site with a fixed number in flight.
 */
async function checkAllSites(sites, options = {}) {
  const concurrency = options.concurrency ?? config.concurrency;
  console.log(`\nChecking ${sites.length} sites, ${concurrency} at a time...\n`);
  return mapPool(sites, concurrency, async (site) => {
    const result = await checkSite(site, { log: console.log, ...options.checkOptions });
    logResult(site, result);
    if (result.is_up && usesSslBypass(site.url) && await sslNowValid(site.url)) {
      console.log(`  ℹ [SSL bypass] ${site.country} — certificate now valid, bypass may be removable`);
    }
    return result;
  });
}

/**
 * Second pass: after a pause, check again every site that failed.
 * A site that is up on either pass counts as up.
 */
async function recheckDownSites(results, sites, options = {}) {
  const delay = options.recheckDelay ?? config.recheckDelay;
  const byId = new Map(sites.map(s => [s.id, s]));
  const down = results.filter(r => !r.is_up && byId.has(r.site_id));
  if (down.length === 0) return results;

  console.log(`\nRecheck: ${down.length} sites failed; checking again in ${Math.round(delay / 1000)}s...`);
  if (delay > 0) await sleep(delay);

  const rechecked = await mapPool(down, options.concurrency ?? config.concurrency, async (first) => {
    const site = byId.get(first.site_id);
    const second = await checkSite(site, { log: console.log, ...options.checkOptions });
    logResult(site, second, ' [recheck]');
    return second;
  });

  const replacements = new Map(rechecked.filter(r => r.is_up).map(r => [r.site_id, r]));
  console.log(`  Recheck recovered ${replacements.size} of ${down.length}.`);
  return results.map(r => replacements.get(r.site_id) || r);
}

/**
 * Full pipeline: first pass, recheck, then a headless browser for
 * whatever is still down.
 */
async function runAllChecks(sites, options = {}) {
  const first = await checkAllSites(sites, options);
  const afterRecheck = await recheckDownSites(first, sites, options);
  const browser = options.recheckWithBrowser ?? recheckWithBrowser;
  const final = await browser(afterRecheck, sites);
  if (options.stats) {
    const downCount = rs => rs.filter(r => !r.is_up).length;
    Object.assign(options.stats, {
      downFirstPass: downCount(first),
      downAfterRecheck: downCount(afterRecheck),
      downFinal: downCount(final),
    });
  }
  return final;
}

/**
 * On GitHub Actions, post the run summary as notice annotations so it shows
 * on the run page and can be read through the API without downloading logs.
 */
function emitAnnotations(summary, stats) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const escape = t => t.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const head = `${DRY_RUN ? 'DRY RUN. ' : ''}${summary.up}/${summary.total} up. ` +
    `Down after first pass: ${stats.downFirstPass}, after recheck: ${stats.downAfterRecheck}, after browser: ${stats.downFinal}.`;
  const lines = summary.downSites.map(s => `${s.country}: ${s.error}`);
  const chunks = [];
  let current = head;
  for (const line of lines) {
    if (current.length + line.length + 1 > 3500) { chunks.push(current); current = ''; }
    current += (current ? '\n' : '') + line;
  }
  chunks.push(current);
  chunks.slice(0, 9).forEach((c, i) => {
    console.log(`::notice title=Uptime summary ${i + 1}/${chunks.length}::${escape(c)}`);
  });
}

/**
 * Generate summary statistics
 */
function generateSummary(results, sites) {
  const up = results.filter(r => r.is_up).length;
  const down = results.filter(r => !r.is_up).length;
  const avgResponseTime = Math.round(
    results
      .filter(r => r.is_up && r.response_time_ms)
      .reduce((sum, r) => sum + r.response_time_ms, 0) /
    results.filter(r => r.is_up && r.response_time_ms).length
  ) || 0;
  
  // Group by region
  const byRegion = {};
  results.forEach((result, i) => {
    const site = sites.find(s => s.id === result.site_id);
    if (site) {
      if (!byRegion[site.region]) {
        byRegion[site.region] = { up: 0, down: 0 };
      }
      if (result.is_up) {
        byRegion[site.region].up++;
      } else {
        byRegion[site.region].down++;
      }
    }
  });
  
  // Get down sites for report
  const downSites = results
    .filter(r => !r.is_up)
    .map(r => {
      const site = sites.find(s => s.id === r.site_id);
      return {
        country: site?.country || 'Unknown',
        url: site?.url || 'Unknown',
        error: r.error_message,
      };
    });
  
  return {
    timestamp: new Date().toISOString(),
    total: results.length,
    up,
    down,
    uptimePercent: ((up / results.length) * 100).toFixed(2),
    avgResponseTime,
    byRegion,
    downSites,
  };
}

/**
 * Main function
 */
async function main() {
  const startTime = Date.now();
  console.log('═'.repeat(60));
  console.log('NSO Uptime Monitor');
  console.log(`Started at: ${new Date().toISOString()}`);
  if (DRY_RUN) console.log('DRY RUN: results will not be written to the database');
  console.log('═'.repeat(60));

  // Ensure logs directory exists
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
  }

  try {
    const { supabase } = require('./supabase');

    // Fetch all active sites
    console.log('\nFetching sites from database...');
    const { data: sites, error: fetchError } = await supabase
      .from('nso_sites')
      .select('*')
      .eq('is_active', true)
      .order('country');
    
    if (fetchError) {
      throw new Error(`Failed to fetch sites: ${fetchError.message}`);
    }
    
    if (!sites || sites.length === 0) {
      console.log('No active sites found in database.');
      console.log('Run `npm run import-sites` to import NSO sites.');
      return;
    }
    
    console.log(`Found ${sites.length} active sites.`);

    // Log SSL bypass hosts
    const bypassSites = sites.filter(s => SSL_BYPASS_HOSTS.has(hostnameOf(s.url)));
    if (bypassSites.length > 0) {
      console.log(`\nSSL bypass enabled for ${bypassSites.length} sites:`);
      bypassSites.forEach(s => console.log(`  → ${s.country}: ${s.url}`));
    }

    // Filter out sites handled exclusively by UptimeRobot before checking
    // (a dry run checks them too, to see whether they are reachable from here)
    const sitesToCheck = DRY_RUN ? sites : sites.filter(s => !UPTIMEROBOT_ONLY_HOSTS.has(hostnameOf(s.url)));
    const skipped = sites.length - sitesToCheck.length;
    if (skipped > 0) {
      console.log(`\nSkipping ${skipped} UptimeRobot-only sites.`);
    }

    // Fetch pass, recheck of failures, then headless browser for what is still down
    const stats = {};
    const finalResults = await runAllChecks(sitesToCheck, { stats });

    if (DRY_RUN) {
      const sitesById = new Map(sites.map(s => [s.id, s]));
      const detailFile = path.join(logsDir, `results-${Date.now()}.json`);
      fs.writeFileSync(detailFile, JSON.stringify(finalResults.map(r => ({
        country: sitesById.get(r.site_id)?.country,
        url: sitesById.get(r.site_id)?.url,
        ...r,
      })), null, 2));
      console.log(`DRY RUN: skipped database write; per-site results saved to ${detailFile}`);
    } else {
      // Remove any existing scheduled checks for these sites in the current hour
      // (prevents duplicates on re-runs or manual triggers)
      const siteIds = finalResults.map(r => r.site_id);
      const hourStart = new Date();
      hourStart.setMinutes(0, 0, 0);
      const { error: deleteError } = await supabase
        .from('uptime_checks')
        .delete()
        .in('site_id', siteIds)
        .eq('check_type', 'scheduled')
        .gte('checked_at', hourStart.toISOString());

      if (deleteError) {
        console.warn(`Warning: failed to clear previous results: ${deleteError.message}`);
      }

      // Insert results into database
      console.log('Saving results to database...');
      const { error: insertError } = await supabase
        .from('uptime_checks')
        .insert(finalResults);

      if (insertError) {
        throw new Error(`Failed to save results: ${insertError.message}`);
      }
    }

    // Generate and display summary
    const summary = generateSummary(finalResults, sitesToCheck);
    
    console.log('\n' + '═'.repeat(60));
    console.log('SUMMARY');
    console.log('═'.repeat(60));
    console.log(`Total Sites:     ${summary.total}`);
    console.log(`Operational:     ${summary.up} (${summary.uptimePercent}%)`);
    console.log(`Down:            ${summary.down}`);
    console.log(`Avg Response:    ${summary.avgResponseTime}ms`);
    console.log(`Down after first pass / recheck / browser: ${stats.downFirstPass} / ${stats.downAfterRecheck} / ${stats.downFinal}`);
    emitAnnotations(summary, stats);
    
    console.log('\nBy Region:');
    Object.entries(summary.byRegion)
      .sort(([a], [b]) => a.localeCompare(b))
      .forEach(([region, stats]) => {
        const percent = ((stats.up / (stats.up + stats.down)) * 100).toFixed(1);
        console.log(`  ${region}: ${stats.up}/${stats.up + stats.down} up (${percent}%)`);
      });
    
    if (summary.downSites.length > 0) {
      console.log('\nDown Sites:');
      summary.downSites.forEach(site => {
        console.log(`  ✗ ${site.country}: ${site.error}`);
      });
    }
    
    // Save summary to log file
    const logFile = path.join(logsDir, `check-${Date.now()}.json`);
    fs.writeFileSync(logFile, JSON.stringify(summary, null, 2));
    console.log(`\nLog saved to: ${logFile}`);
    
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\nCompleted in ${duration}s`);
    console.log('═'.repeat(60));
    
  } catch (error) {
    console.error('\n❌ Error:', error.message);
    process.exit(1);
  }
}

// Run if executed directly (not imported as module)
if (require.main === module) {
  main();
}

module.exports = { checkAllSites, recheckDownSites, runAllChecks, emitAnnotations, UPTIMEROBOT_ONLY_HOSTS };
