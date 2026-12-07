/**
 * Anonymous usage statistics, sent to Thoth (README, "Usage statistics / Telemetry"). The sender, thoth-client.cjs, is a
 * verbatim copy from the Thoth repo: never edit it. On unless TELEMETRY=false. Nothing here may affect the app: the
 * client swallows its own errors, and start() never throws.
 */
const path = require('path');
const thoth = require('./thoth-client.cjs');
const { logger } = require('./logger');
const config = require('./config');
const database = require('../sql/database');
const lidarrClient = require('./lidarrClient');
const { resolveMusicBrainzSources } = require('./mbSources');
const pkg = require('../../package.json');

const APP_ID = 'ofernander/nulmd';

let handle = null;

// Counts go out as ranges: the dashboard tallies installs per value, so exact figures would all be different
const LIBRARY_EDGES = [50, 200, 1000];                       // artists in Lidarr
const CACHE_EDGES = [100, 1000, 10000, 100000, 1000000];     // artists, albums and images nuLMD holds

function bucket(count, edges) {
  if (count === 0) return '0';
  let low = 1;
  for (const high of edges) {
    if (count <= high) return `${low}-${high}`;
    low = high + 1;
  }
  return `${edges[edges.length - 1]}+`;
}

// Read at every ping, so it reports how nuLMD is set up now. Anything not known yet is left out, never guessed.
async function custom() {
  const lidarr = config.lidarrSettings();
  const sources = resolveMusicBrainzSources(config.get('providers.musicbrainz', {}) || {}).filter(s => s.enabled);
  const fields = {
    lidarrIntegration: lidarr.enabled,
    fanartEnabled: config.fanartSettings().enabled,
    ws2Enabled: config.get('ws2.enabled', true) !== false,
    mbSources: sources.filter(s => s.type !== 'lmd').length,
    lmdUpstreams: sources.filter(s => s.type === 'lmd').length,
    ttlDays: Number(config.get('metadata.ttlDays', 30))
  };

  if (lidarr.enabled) {
    const stats = lidarrClient.getStats();
    fields.lidarrConnected = stats.connected;
    if (stats.lastMapRefresh) fields.lidarrArtists = bucket(stats.artistCount, LIBRARY_EDGES);
    const version = /^(\d+)\.(\d+)/.exec(stats.version || '');
    if (version) fields.lidarrVersion = `${version[1]}.${version[2]}`;
  }

  try {
    const [{ rows }, stats] = await Promise.all([
      database.query("SELECT current_setting('server_version_num')::int / 10000 AS pg_major, EXISTS (SELECT 1 FROM ws2_api_keys) AS has_keys"),
      database.getStats()   // the dashboard's own counts, so both always agree
    ]);
    fields.pgMajor = rows[0].pg_major;
    fields.ws2KeySet = rows[0].has_keys || !!config.get('ws2.apiKey', '');   // the same two places mbWs/keys.js checks
    fields.cachedArtists = bucket(Number(stats.artist_count), CACHE_EDGES);
    fields.cachedAlbums = bucket(Number(stats.album_count), CACHE_EDGES);
    fields.cachedImages = bucket(Number(stats.cached_images), CACHE_EDGES);
  } catch {
    // Database not answering: the fields read from it are left out of this ping
  }

  return fields;
}

function start() {
  stop();
  try {
    handle = thoth.start({
      app: APP_ID,
      version: pkg.version,
      dataDir: path.dirname(config.configPath),   // /app/config, the mounted config volume: survives upgrades and recreates
      enabled: String(process.env.TELEMETRY || '').trim().toLowerCase() !== 'false',
      core: { runtime: process.env.NULMD_RUNTIME === 'docker' ? 'docker' : 'source' },
      custom,
      debug: message => logger.debug(message)
    });
  } catch (err) {
    logger.debug(`thoth: not started, ${err.message}`);
  }
}

function stop() {
  if (handle) handle.stop();
  handle = null;
}

module.exports = { start, stop, custom, bucket, LIBRARY_EDGES, CACHE_EDGES, APP_ID };
