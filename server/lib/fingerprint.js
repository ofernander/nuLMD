// AcoustID has already run in Lidarr. The input is a flat list of possible
// recording MBIDs, not one ID per file. Let Lidarr score the actual tracks.
const MAX_IDS = 500;
const MAX_BROWSES = 6;
const MAX_COLD_GROUPS = 2;
const MAX_ALBUMS = 8;
const SEARCH_MS = 25000;

// Stop waiting for remote work without cancelling a shared cache fill.
async function until(deadline, operation) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Fingerprint search deadline reached');
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Fingerprint search timed out')), remaining);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function search(body, { database, blocklist, registry, metaHandler, logger, proxy }, budget = SEARCH_MS) {
  if (!Array.isArray(body) || body.length > MAX_IDS ||
      body.some(id => typeof id !== 'string' || !blocklist.UUID.test(id))) {
    throw Object.assign(new Error('Expected up to 500 recording MBIDs'), { status: 400 });
  }
  const ids = [...new Set(body.map(id => id.toLowerCase()))];
  if (!ids.length) return [];

  const deadline = Date.now() + budget;
  const groups = new Map();
  const found = new Set();
  function add(recording, release, group, complete, album) {
    if (blocklist.isBlocked('release', release) || blocklist.isBlocked('release_group', group)) return;
    if (!groups.has(group)) groups.set(group, { id: group, recordings: new Set(), releases: new Set() });
    const candidate = groups.get(group);
    candidate.recordings.add(recording);
    candidate.releases.add(release);
    candidate.complete ||= complete;
    candidate.album ||= album;
    found.add(recording);
  }

  const { rows } = await database.query(`
    SELECT DISTINCT t.recording_mbid, r.mbid AS release_id, g.mbid AS group_id,
                    g.releases_complete_at IS NOT NULL AS complete
    FROM tracks t
    JOIN releases r ON r.mbid = t.release_mbid
    JOIN release_groups g ON g.mbid = r.release_group_mbid
    WHERE t.recording_mbid = ANY($1::uuid[])`, [ids]);
  for (const row of rows) {
    add(row.recording_mbid, row.release_id, row.group_id, row.complete, false);
  }

  let failed = false;
  const missing = ids.filter(id => !found.has(id));
  for (const recording of missing.slice(0, MAX_BROWSES)) {
    if (Date.now() >= deadline) { failed = true; break; }
    try {
      // Use the pool's short search retry profile and shared rate limiter.
      const hits = await until(deadline, () => proxy.remember(`fingerprint:v1:${recording}`, async () => {
        const mb = registry.getProvider('musicbrainz').onlyMusicBrainz();
        const page = await mb.getSearch('/release', { recording, inc: 'release-groups', limit: 100 });
        if (!Array.isArray(page.releases)) throw new Error('Missing releases');
        return page.releases.map(release => {
          const group = release['release-group'];
          if (!blocklist.UUID.test(group?.id) || !blocklist.UUID.test(release.id)) {
            throw new Error('Invalid release or group ID');
          }
          return { release: release.id, group: group.id, album: group['primary-type'] === 'Album' };
        });
      }));
      for (const hit of hits) add(recording, hit.release, hit.group, false, hit.album);
    } catch (error) {
      if (error.response?.status === 404) continue;
      logger.warn(`Fingerprint browse failed: ${error.message}`);
      failed = true;
      break;
    }
  }

  const ranked = [...groups.values()].sort((a, b) =>
    b.recordings.size - a.recordings.size || Number(b.complete) - Number(a.complete) ||
    Number(b.album) - Number(a.album) || b.releases.size - a.releases.size || a.id.localeCompare(b.id));
  const albums = [];
  let cold = 0;
  for (const group of ranked) {
    if (albums.length >= MAX_ALBUMS) break;
    if (!group.complete) {
      if (cold >= MAX_COLD_GROUPS || Date.now() >= deadline) { failed = true; continue; }
      cold++;
    }
    try {
      const load = () => metaHandler.ensureAlbum(group.id);
      const { formatted } = group.complete ? await load() : await until(deadline, load);
      if (formatted.releases.length) albums.push(formatted);
    } catch (error) {
      logger.warn(`Fingerprint album ${group.id} failed: ${error.message}`);
      failed = true;
    }
  }
  if (!albums.length && failed) {
    throw Object.assign(new Error('Fingerprint lookup unavailable'), { status: 503 });
  }
  return albums;
}

module.exports = { search };
