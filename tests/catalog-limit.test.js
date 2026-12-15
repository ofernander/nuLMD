// CATALOG_MAX_GROUPS, and an artist over the release-group limit is not queued again at every Lidarr request
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn(), getArtist: jest.fn() }));

const metaHandler = require('../server/lib/metaHandler');
const database = require('../server/sql/database');
const { registry } = require('../server/lib/providerRegistry');

const ARTIST = '70248960-cb53-4ea4-943a-edb18f7d336f';

beforeEach(() => {
  delete process.env.CATALOG_MAX_GROUPS;
  metaHandler.overLimitAt = new Map();
  database.query.mockReset();
  database.getArtist.mockReset();
  jest.restoreAllMocks();
});

afterEach(() => jest.useRealTimers());

// A MusicBrainz provider whose release-group browse refuses past maxTotal, as the real _browseAll does
function browseWith(total) {
  const seen = {};
  const mb = {
    browseReleaseGroups: jest.fn(async (mbid, { maxTotal }) => {
      seen.maxTotal = maxTotal;
      if (maxTotal && total > maxTotal) {
        throw Object.assign(new Error(`MusicBrainz: /release-group has ${total} items, over the limit of ${maxTotal}`), { overLimit: true });
      }
      throw new Error('stop after the limit check');
    })
  };
  jest.spyOn(registry, 'getProvider').mockImplementation(name => (name === 'musicbrainz' ? mb : null));
  jest.spyOn(metaHandler, 'catalogUnchanged').mockResolvedValue(false);
  jest.spyOn(metaHandler, 'getArtist').mockResolvedValue();
  database.getArtist.mockResolvedValue({ mbid: ARTIST, ttl_expires_at: new Date(Date.now() + 1e9) });
  return seen;
}

test('unset, the limit is 2000', async () => {
  const seen = browseWith(2148);
  await expect(metaHandler.ingestCatalog(ARTIST)).rejects.toMatchObject({ overLimit: true });
  expect(seen.maxTotal).toBe(2000);
});

test('CATALOG_MAX_GROUPS changes the limit', async () => {
  process.env.CATALOG_MAX_GROUPS = '5000';
  const seen = browseWith(2148);
  await expect(metaHandler.ingestCatalog(ARTIST)).rejects.toThrow('stop after the limit check');
  expect(seen.maxTotal).toBe(5000);
});

test('an empty or invalid CATALOG_MAX_GROUPS counts as unset', async () => {
  for (const value of ['', ' ', 'lots', '-5', '0', '2.5']) {
    process.env.CATALOG_MAX_GROUPS = value;
    const seen = browseWith(10);
    await metaHandler.ingestCatalog(ARTIST).catch(() => {});
    expect(seen.maxTotal).toBe(2000);
  }
});

test('an artist over the limit is not due for a day, then due again', async () => {
  jest.useFakeTimers({ now: new Date('2026-11-28T20:00:00Z') });
  database.getArtist.mockResolvedValue({ mbid: ARTIST, catalog_complete_at: null });
  expect(await metaHandler.catalogDue(ARTIST)).toBe(true);

  metaHandler.markOverLimit(ARTIST);
  expect(await metaHandler.catalogDue(ARTIST)).toBe(false);

  jest.setSystemTime(new Date('2026-11-29T19:59:00Z'));
  expect(await metaHandler.catalogDue(ARTIST)).toBe(false);

  jest.setSystemTime(new Date('2026-11-29T20:01:00Z'));
  expect(await metaHandler.catalogDue(ARTIST)).toBe(true);
});

test('the catalog job marks an artist it skips for its size', async () => {
  const { processJob } = require('../server/lib/jobProcessor');
  jest.spyOn(metaHandler, 'ingestCatalog').mockRejectedValue(
    Object.assign(new Error('MusicBrainz: /release-group has 2148 items, over the limit of 2000'), { overLimit: true }));
  await processJob({ id: 1, job_type: 'fetch_artist_albums', entity_mbid: ARTIST, root_artist_mbid: ARTIST, metadata: {}, attempts: 1 });
  expect(metaHandler.recentlyOverLimit(ARTIST)).toBe(true);
  database.getArtist.mockResolvedValue({ mbid: ARTIST, catalog_complete_at: null });
  expect(await metaHandler.catalogDue(ARTIST)).toBe(false);
});
