// The album artwork settings: the Cover Art Archive size, which album image types are fetched, and which albums get images
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const config = require('../server/lib/config');
const artwork = require('../server/lib/artwork');
const lidarrClient = require('../server/lib/lidarrClient');
const database = require('../server/sql/database');

const ENV = ['CAA_COVER_SIZE', 'ALBUM_IMAGE_TYPES', 'ALBUM_IMAGES'];

beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  config.config = {};
  artwork._reset();
  lidarrClient.enabled = true;
  lidarrClient.client = { get: jest.fn(), post: jest.fn() };
  lidarrClient.artistMap = new Map([['artist-1', { id: 7 }]]);
  lidarrClient.lastMapRefresh = Date.now();
  lidarrClient.wantedCache.clear();
  database.query.mockReset();
  jest.restoreAllMocks();
});

function caa() {
  const CoverArtArchiveProvider = require('../server/providers/coverartarchive');
  return new CoverArtArchiveProvider({});
}

const FRONT = { types: ['Front'], image: 'https://archive/orig.jpg', thumbnails: { 250: 'https://archive/250.jpg', 1200: 'https://archive/1200.jpg' } };

test('size 1200 gives the archive\'s front-1200 address', () => {
  process.env.CAA_COVER_SIZE = '1200';
  expect(caa().directCover('rg-1')[0].Url).toBe('https://coverartarchive.org/release-group/rg-1/front-1200');
});

test('size 1200 picks the 1200 thumbnail, and the original when there is none', () => {
  process.env.CAA_COVER_SIZE = '1200';
  const old = { types: ['Front'], image: 'https://archive/old.jpg', thumbnails: { small: 'https://archive/s.jpg' } };
  expect(caa().extractImages([FRONT]).map(i => i.Url)).toEqual(['https://archive/1200.jpg']);
  expect(caa().extractImages([old]).map(i => i.Url)).toEqual(['https://archive/old.jpg']);
});

test('unset, both URLs are the original size, as before', () => {
  expect(caa().directCover('rg-1')[0].Url).toBe('https://coverartarchive.org/release-group/rg-1/front');
  expect(caa().extractImages([FRONT]).map(i => i.Url)).toEqual(['https://archive/orig.jpg']);
});

test('an unknown size falls back to the original', () => {
  process.env.CAA_COVER_SIZE = '800';
  expect(artwork.caaSize()).toBe('original');
});

test('album types Cover fetches no disc image', async () => {
  process.env.ALBUM_IMAGE_TYPES = 'Cover';
  expect(artwork.albumImageTypes()).toEqual(['Cover']);
  const backgroundJobQueue = require('../server/lib/backgroundJobQueue');
  const { registry } = require('../server/lib/providerRegistry');
  const provider = {
    name: 'deezer',
    getAlbumImages: jest.fn(async () => [{ CoverType: 'Cover', Url: 'c' }, { CoverType: 'Disc', Url: 'd' }])
  };
  jest.spyOn(registry, 'getProvider').mockImplementation(name => (name === 'deezer' ? provider : null));
  const stored = jest.spyOn(backgroundJobQueue, '_storeImageUrls').mockResolvedValue();
  jest.spyOn(backgroundJobQueue, '_recordImageCheck').mockResolvedValue();
  database.query.mockImplementation(async sql => (sql.includes('rg.title') ? { rows: [{ title: 'T' }] } : { rows: [] }));

  await backgroundJobQueue._fetchAlbumImages('rg-1', true);

  expect(stored.mock.calls.map(c => c[2][0].CoverType)).toEqual(['Cover']);
});

test('albums wanted keeps only monitored or owned release groups', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  lidarrClient.client.get.mockResolvedValue({ data: [
    { foreignAlbumId: 'monitored', monitored: true, statistics: { trackFileCount: 0 } },
    { foreignAlbumId: 'owned', monitored: false, statistics: { trackFileCount: 9 } },
    { foreignAlbumId: 'neither', monitored: false, statistics: { trackFileCount: 0 } }
  ] });

  const kept = await artwork.wantedReleaseGroups('artist-1', ['monitored', 'owned', 'neither', 'unknown']);

  expect(kept).toEqual(['monitored', 'owned']);
  expect(lidarrClient.client.get).toHaveBeenCalledWith('/album', { params: { artistId: 7 } });
});

test('albums wanted with Lidarr unreachable keeps none', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  lidarrClient.client.get.mockRejectedValue(new Error('ECONNREFUSED'));
  expect(await artwork.wantedReleaseGroups('artist-1', ['a', 'b'])).toEqual([]);
});

test('albums wanted with the Lidarr integration off acts as all', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  lidarrClient.enabled = false;
  expect(await artwork.wantedReleaseGroups('artist-1', ['a', 'b'])).toEqual(['a', 'b']);
});

test('albums all ignores Lidarr', async () => {
  expect(await artwork.wantedReleaseGroups('artist-1', ['a', 'b'])).toEqual(['a', 'b']);
  expect(lidarrClient.client.get).not.toHaveBeenCalled();
});

test('each environment variable overrides its config.yml key', () => {
  config.config = { providers: { coverartarchive: { size: '500' } }, images: { albumTypes: ['Cover'], albums: 'wanted' } };
  expect([artwork.caaSize(), artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual(['500', ['Cover'], 'wanted']);

  Object.assign(process.env, { CAA_COVER_SIZE: '1200', ALBUM_IMAGE_TYPES: 'Cover,Disc', ALBUM_IMAGES: 'all' });
  expect([artwork.caaSize(), artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual(['1200', ['Cover', 'Disc'], 'all']);

  // an empty variable counts as unset
  Object.assign(process.env, { CAA_COVER_SIZE: '', ALBUM_IMAGE_TYPES: ' ', ALBUM_IMAGES: '' });
  expect([artwork.caaSize(), artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual(['500', ['Cover'], 'wanted']);

  // and with neither, the defaults
  config.config = {};
  expect([artwork.caaSize(), artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual(['original', ['Cover', 'Disc'], 'all']);
});

test('imagesDue with albums wanted is true only for a wanted album without a cover', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  const backgroundJobQueue = require('../server/lib/backgroundJobQueue');
  const metaHandler = require('../server/lib/metaHandler');
  jest.spyOn(backgroundJobQueue, 'hasArtistImageProvider').mockReturnValue(false);
  jest.spyOn(backgroundJobQueue, 'hasAlbumImageProvider').mockReturnValue(true);
  jest.spyOn(lidarrClient, 'isInLidarr').mockResolvedValue(true);
  // 'covered' has its cover; the other two have none
  jest.spyOn(backgroundJobQueue, 'albumsNeedingImages').mockImplementation(async mbids => mbids.filter(m => m !== 'covered'));
  jest.spyOn(metaHandler, 'getArtistReleaseGroups').mockResolvedValue(['covered', 'bare-unwanted', 'bare-wanted']);
  const lidarrSays = wanted => lidarrClient.client.get.mockResolvedValue({ data: wanted.map(id => (
    { foreignAlbumId: id, monitored: true, statistics: { trackFileCount: 0 } })) });

  lidarrSays(['covered']);
  expect(await metaHandler.imagesDue('artist-1')).toBe(false);
  lidarrClient.wantedCache.clear();
  lidarrSays(['covered', 'bare-wanted']);
  expect(await metaHandler.imagesDue('artist-1')).toBe(true);
});

test('a catalog run with albums wanted queues images only for the wanted albums', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  const backgroundJobQueue = require('../server/lib/backgroundJobQueue');
  const metaHandler = require('../server/lib/metaHandler');
  const { processJob } = require('../server/lib/jobProcessor');
  jest.spyOn(backgroundJobQueue, 'hasAlbumImageProvider').mockReturnValue(true);
  jest.spyOn(backgroundJobQueue, 'hasArtistImageProvider').mockReturnValue(false);
  jest.spyOn(backgroundJobQueue, 'albumsNeedingWiki').mockResolvedValue([]);
  jest.spyOn(backgroundJobQueue, 'albumsNeedingImages').mockImplementation(async mbids => mbids);
  jest.spyOn(backgroundJobQueue, 'isJobActive').mockResolvedValue(true);
  jest.spyOn(backgroundJobQueue, 'artistNeedsWiki').mockResolvedValue(false);
  jest.spyOn(lidarrClient, 'isInLidarr').mockResolvedValue(true);
  jest.spyOn(metaHandler, 'getArtistReleaseGroups').mockResolvedValue(['owned', 'neither']);
  lidarrClient.client.get.mockResolvedValue({ data: [
    { foreignAlbumId: 'owned', monitored: false, statistics: { trackFileCount: 12 } },
    { foreignAlbumId: 'neither', monitored: false, statistics: { trackFileCount: 0 } }] });
  const queued = jest.spyOn(backgroundJobQueue, 'queueJob').mockResolvedValue(1);
  const forced = jest.spyOn(backgroundJobQueue, 'forceQueueJob').mockResolvedValue(1);

  await processJob({ id: 9, job_type: 'fetch_artist_albums', entity_mbid: 'artist-1', metadata: { imagesOnly: true } });

  const imageJobs = [...queued.mock.calls, ...forced.mock.calls].filter(c => c[0] === 'fetch_album_images').map(c => c[2]);
  expect(imageJobs).toEqual(['owned']);
});

test('albums wanted gates the web UI album request too, one Lidarr call per artist a minute', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  database.query.mockResolvedValue({ rows: [{ artist_mbid: 'artist-1' }] });
  lidarrClient.client.get.mockResolvedValue({ data: [
    { foreignAlbumId: 'monitored', monitored: true, statistics: { trackFileCount: 0 } }] });
  expect(await artwork.albumWanted('monitored')).toBe(true);
  expect(await artwork.albumWanted('other')).toBe(false);
  expect(lidarrClient.client.get).toHaveBeenCalledTimes(1);

  delete process.env.ALBUM_IMAGES;
  expect(await artwork.albumWanted('other')).toBe(true);
});

test('albums wanted asks the credited artist for an album with no artist link (Various Artists)', async () => {
  process.env.ALBUM_IMAGES = 'wanted';
  lidarrClient.artistMap = new Map([['various-artists', { id: 5 }]]);
  database.query.mockImplementation(async sql => (sql.includes('artist_credit') ? { rows: [{ artist_mbid: 'various-artists' }] } : { rows: [] }));
  lidarrClient.client.get.mockResolvedValue({ data: [
    { foreignAlbumId: 'rg-va', monitored: false, statistics: { trackFileCount: 22 } }] });

  expect(await artwork.albumWanted('rg-va')).toBe(true);
  expect(lidarrClient.client.get).toHaveBeenCalledWith('/album', { params: { artistId: 5 } });
});
