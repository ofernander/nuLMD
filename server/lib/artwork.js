/**
 * Which album artwork is fetched.
 *
 * Two settings, each a config.yml key that an environment variable overrides (an empty variable counts as unset).
 * Unset, nothing changes:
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

// Artists Lidarr has, but with no albums yet (see wantedAlbumIds): artist MBID -> { since, checks }
const undecided = new Map();
const RECHECK_MAX = 3;                     // how many times imagesDue may ask for another look
const RECHECK_WINDOW_MS = 30 * 60 * 1000;  // and for how long after the first empty answer

/** Of these release groups, the ones Lidarr wants; none when Lidarr could not say. */
function filterWanted(releaseGroups, wanted) {
  if (!wanted || !wanted.reachable) return [];
  return releaseGroups.filter(mbid => wanted.ids.has(mbid));
}

/**
 * Of an artist's release groups, the ones that may get images: all of them, or with `wanted` the ones Lidarr wants,
 * as { groups, undecided }. `undecided` is true when Lidarr has the artist but lists no albums for it yet (it creates
 * them when its refresh finishes): that says nothing about which albums are wanted, so no images are chosen now and
 * the caller may look again later. `wanted` needs the Lidarr integration; without it, it acts as all.
 */
async function wantedCandidates(artistMbid, releaseGroups) {
  if (albumImagesMode() !== 'wanted') return { groups: releaseGroups, undecided: false };
  const lidarrClient = require('./lidarrClient');
  if (!lidarrClient.enabled) {
    warnOnce('album images "wanted" needs the Lidarr integration, which is off; using all');
    return { groups: releaseGroups, undecided: false };
  }
  const wanted = await lidarrClient.wantedAlbumIds(artistMbid);
  const isUndecided = !!wanted.reachable && !!wanted.noAlbums;
  if (!isUndecided) undecided.delete(artistMbid);
  const kept = filterWanted(releaseGroups, wanted);
  logger.debug(`Artwork: artist ${artistMbid}: ${kept.length} of ${releaseGroups.length} albums wanted in Lidarr` +
    (isUndecided ? ' (Lidarr lists no albums for it yet)' : ''));
  return { groups: kept, undecided: isUndecided };
}

/** wantedCandidates, groups only. */
async function wantedReleaseGroups(artistMbid, releaseGroups) {
  return (await wantedCandidates(artistMbid, releaseGroups)).groups;
}

/**
 * Whether an undecided artist may be looked at again: a few times in the half hour after the first empty answer,
 * then not until Lidarr lists albums for it. An artist Lidarr really holds no albums for is not asked about forever.
 */
function mayRecheck(artistMbid) {
  const now = Date.now();
  let entry = undecided.get(artistMbid);
  if (!entry) { entry = { since: now, checks: 0 }; undecided.set(artistMbid, entry); }
  entry.checks += 1;
  return entry.checks <= RECHECK_MAX && now - entry.since < RECHECK_WINDOW_MS;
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
  undecided.clear();
}

module.exports = {
  albumImageTypes, albumImagesMode, filterWanted, wantedCandidates, wantedReleaseGroups, mayRecheck, albumWanted,
  _reset
};
