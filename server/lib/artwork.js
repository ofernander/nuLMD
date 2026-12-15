/**
 * Which album artwork is fetched, and at what size.
 *
 * Three settings, each a config.yml key that an environment variable overrides (an empty variable counts as unset).
 * Unset, nothing changes:
 *   providers.coverartarchive.size  CAA_COVER_SIZE     original (default), 250, 500 or 1200: the sizes the archive
 *                                                      serves ready-made
 *   images.albumTypes               ALBUM_IMAGE_TYPES  [Cover, Disc] (default) or [Cover]; comma-separated in the env
 *   images.albums                   ALBUM_IMAGES       all (default), or wanted: only the albums Lidarr has for the
 *                                                      artist that are monitored or have track files
 *
 * images.albums gates the image jobs of an artist's catalog run, imagesDue (the catch-up on an artist request) and the
 * web UI's album request (GET /api/album/:mbid). It needs the Lidarr integration; without it, it acts as all.
 *
 * An album's artists are its artist_release_groups rows, or else the first artist of its credit: Various Artists
 * compilations get no artist_release_groups row, and Lidarr files them under the credited artist.
 */
const config = require('./config');
const { logger } = require('./logger');

const CAA_SIZES = ['original', '250', '500', '1200'];
const ALBUM_TYPES = ['Cover', 'Disc'];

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
  if (Array.isArray(saved)) return saved.length ? saved : null;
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

/** An archive image's URL at the configured size: its thumbnail of that size, or the original when it has none. */
function caaImageUrl(image, size = caaSize()) {
  if (size === 'original') return image.image;
  return (image.thumbnails && image.thumbnails[size]) || image.image;
}

function albumImageTypes() {
  const value = setting('ALBUM_IMAGE_TYPES', 'images.albumTypes');
  if (value === null) return [...ALBUM_TYPES];
  const listed = (Array.isArray(value) ? value : String(value).split(',')).map(t => String(t).trim()).filter(Boolean);
  const known = ALBUM_TYPES.filter(t => listed.includes(t));
  if (known.length === 0) {
    warnOnce(`album image types "${listed.join(',')}" name none of ${ALBUM_TYPES.join(', ')}; using both`);
    return [...ALBUM_TYPES];
  }
  return known;
}

function albumImagesMode() {
  const value = setting('ALBUM_IMAGES', 'images.albums');
  if (value === null || value === 'all') return 'all';
  if (value === 'wanted') return 'wanted';
  warnOnce(`album images "${value}" is neither all nor wanted; using all`);
  return 'all';
}

/** Of these release groups, the ones Lidarr wants; none when Lidarr could not say. */
function filterWanted(releaseGroups, wanted) {
  if (!wanted || !wanted.reachable) return [];
  return releaseGroups.filter(mbid => wanted.ids.has(mbid));
}

/**
 * Of an artist's release groups, the ones that may get images: all of them, or with `wanted` the ones Lidarr wants
 * (none when Lidarr cannot be asked). `wanted` needs the Lidarr integration; without it, it acts as all.
 */
async function wantedReleaseGroups(artistMbid, releaseGroups) {
  if (albumImagesMode() !== 'wanted') return releaseGroups;
  const lidarrClient = require('./lidarrClient');
  if (!lidarrClient.enabled) {
    warnOnce('album images "wanted" needs the Lidarr integration, which is off; using all');
    return releaseGroups;
  }
  const kept = filterWanted(releaseGroups, await lidarrClient.wantedAlbumIds(artistMbid));
  logger.debug(`Artwork: artist ${artistMbid}: ${kept.length} of ${releaseGroups.length} albums wanted in Lidarr`);
  return kept;
}

/** The first artist of a release group's credit, or null. */
async function creditedArtist(rgMbid) {
  const database = require('../sql/database');
  const result = await database.query(
    "SELECT artist_credit->0->'artist'->>'id' AS artist_mbid FROM release_groups WHERE mbid = $1", [rgMbid]);
  return result.rows[0]?.artist_mbid || null;
}

/** Whether one album may get images (its artists' wanted lists; any of them will do). */
async function albumWanted(rgMbid) {
  if (albumImagesMode() !== 'wanted') return true;
  const database = require('../sql/database');
  const artists = await database.query(
    'SELECT artist_mbid FROM artist_release_groups WHERE release_group_mbid = $1', [rgMbid]);
  if (artists.rows.length === 0) {
    const credited = await creditedArtist(rgMbid);
    if (credited) artists.rows.push({ artist_mbid: credited });
  }
  for (const { artist_mbid: artistMbid } of artists.rows) {
    if ((await wantedReleaseGroups(artistMbid, [rgMbid])).length > 0) return true;
  }
  return false;
}

function _reset() {
  warned.clear();
}

module.exports = {
  caaSize, caaCoverUrl, caaImageUrl, albumImageTypes, albumImagesMode, filterWanted, wantedReleaseGroups, albumWanted,
  _reset
};
