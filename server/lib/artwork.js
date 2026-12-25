/**
 * Which size of album artwork is fetched from the Cover Art Archive.
 *
 *   providers.coverartarchive.size  CAA_COVER_SIZE  original (default), 250, 500 or 1200: the sizes the archive
 *                                                   serves ready-made
 *
 * The environment variable overrides the config.yml key (an empty variable counts as unset). Unset, nothing changes.
 */
const config = require('./config');
const { logger } = require('./logger');

const CAA_SIZES = ['original', '250', '500', '1200'];

const warned = new Set();
function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  logger.warn(`Artwork: ${message}`);
}

function setting(envName, key) {
  const fromEnv = String(process.env[envName] ?? '').trim();
  if (fromEnv) return fromEnv;
  const saved = config.get(key, null);
  if (saved === null || saved === undefined) return null;
  return String(saved).trim() || null;
}

function caaSize() {
  const size = setting('CAA_COVER_SIZE', 'providers.coverartarchive.size');
  if (size === null) return 'original';
  if (!CAA_SIZES.includes(String(size))) {
    warnOnce(`cover size "${size}" is not one of ${CAA_SIZES.join(', ')}; using original`);
    return 'original';
  }
  return String(size);
}

/** The archive's own address for a release group's front cover, at the configured size. */
function caaCoverUrl(mbid, size = caaSize()) {
  return `https://coverartarchive.org/release-group/${mbid}/front${size === 'original' ? '' : `-${size}`}`;
}

/**
 * The original-size address for a sized front-cover address, or null if the URL is not one. The archive answers a sized
 * address with a redirect to a file that may not exist (older images have no 1200 copy), so a 404 on it is retried
 * at this address.
 */
function caaOriginalUrl(url) {
  const match = /^(https:\/\/coverartarchive\.org\/release-group\/[^/]+\/front)-(?:250|500|1200)$/.exec(url);
  return match ? match[1] : null;
}

/** An archive image's URL at the configured size: its thumbnail of that size, or the original when it has none. */
function caaImageUrl(image, size = caaSize()) {
  if (size === 'original') return image.image;
  return (image.thumbnails && image.thumbnails[size]) || image.image;
}

function _reset() {
  warned.clear();
}

module.exports = { caaSize, caaCoverUrl, caaOriginalUrl, caaImageUrl, _reset };
