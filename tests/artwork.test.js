// The album image settings: which image types are fetched, and which albums get images
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const config = require('../server/lib/config');
const artwork = require('../server/lib/artwork');
const lidarrClient = require('../server/lib/lidarrClient');
const database = require('../server/sql/database');

const ENV = ['ALBUM_IMAGE_TYPES', 'ALBUM_IMAGES'];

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
  config.config = { images: { albumTypes: ['Cover'], albums: 'wanted' } };
  expect([artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual([['Cover'], 'wanted']);

  Object.assign(process.env, { ALBUM_IMAGE_TYPES: 'Cover,Disc', ALBUM_IMAGES: 'all' });
  expect([artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual([['Cover', 'Disc'], 'all']);

  // an empty variable counts as unset
  Object.assign(process.env, { ALBUM_IMAGE_TYPES: ' ', ALBUM_IMAGES: '' });
  expect([artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual([['Cover'], 'wanted']);

  // and with neither, the defaults
  config.config = {};
  expect([artwork.albumImageTypes(), artwork.albumImagesMode()]).toEqual([['Cover', 'Disc'], 'all']);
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

// The sequence for an artist just added to Lidarr: the catalog job tells Lidarr to refresh without waiting and asks
// which albums are wanted, before Lidarr has created any; the final refresh follows within the minute.
describe('an artist whose albums Lidarr creates after the first check', () => {
  const RGS = ['wanted-1', 'wanted-2', 'unmonitored'];
  const album = (id, monitored) => ({ foreignAlbumId: id, monitored, statistics: { trackFileCount: 0 } });
  let metaHandler, backgroundJobQueue, processJob, queued, lidarrAlbums, now;

  beforeEach(() => {
    process.env.ALBUM_IMAGES = 'wanted';
    backgroundJobQueue = require('../server/lib/backgroundJobQueue');
    metaHandler = require('../server/lib/metaHandler');
    ({ processJob } = require('../server/lib/jobProcessor'));
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    lidarrClient.lastMapRefresh = now;
    lidarrAlbums = [];
    lidarrClient.client.get.mockImplementation(async () => ({ data: lidarrAlbums }));
    jest.spyOn(backgroundJobQueue, 'hasAlbumImageProvider').mockReturnValue(true);
    jest.spyOn(backgroundJobQueue, 'hasArtistImageProvider').mockReturnValue(false);
    jest.spyOn(backgroundJobQueue, 'albumsNeedingWiki').mockResolvedValue([]);
    jest.spyOn(backgroundJobQueue, 'albumsNeedingImages').mockImplementation(async mbids => mbids);
    jest.spyOn(backgroundJobQueue, 'isJobActive').mockResolvedValue(true);
    jest.spyOn(backgroundJobQueue, 'artistNeedsWiki').mockResolvedValue(false);
    jest.spyOn(backgroundJobQueue, 'triggerCatalogRefresh').mockResolvedValue();
    jest.spyOn(backgroundJobQueue, 'queueJob').mockResolvedValue(1);
    jest.spyOn(backgroundJobQueue, 'forceQueueJob').mockResolvedValue(1);
    jest.spyOn(lidarrClient, 'isInLidarr').mockResolvedValue(true);
    jest.spyOn(metaHandler, 'ingestCatalog').mockResolvedValue({ groups: 3, releases: 9, firstTime: true });
    jest.spyOn(metaHandler, 'getArtistReleaseGroups').mockResolvedValue(RGS);
    queued = () => backgroundJobQueue.queueJob.mock.calls.filter(c => c[0] === 'fetch_album_images').map(c => c[2]);
  });

  const catalogJob = () => processJob({ id: 9, job_type: 'fetch_artist_albums', entity_mbid: 'artist-1', metadata: {} });
  const imagesOnlyJob = () => processJob({ id: 10, job_type: 'fetch_artist_albums', entity_mbid: 'artist-1', metadata: { imagesOnly: true } });

  test('covers for the wanted albums are queued by the final refresh, inside the minute', async () => {
    // 1. the catalog job: Lidarr is refreshing and lists no albums yet
    await catalogJob();
    expect(queued()).toEqual([]);

    // 2. seconds later Lidarr has created the albums and its final refresh asks for the artist
    now += 5_000;
    lidarrAlbums = [album('wanted-1', true), album('wanted-2', true), album('unmonitored', false)];
    expect(await metaHandler.imagesDue('artist-1')).toBe(true);

    // 3. the catch-up job that request queues
    await imagesOnlyJob();
    expect(queued()).toEqual(['wanted-1', 'wanted-2']);
  });

  test('an empty answer is not cached', async () => {
    expect(await lidarrClient.wantedAlbumIds('artist-1')).toMatchObject({ reachable: true, noAlbums: true });
    lidarrAlbums = [album('wanted-1', true)];
    expect([...(await lidarrClient.wantedAlbumIds('artist-1')).ids]).toEqual(['wanted-1']);
    expect(lidarrClient.client.get).toHaveBeenCalledTimes(2);
  });

  test('a list with albums is still kept a minute', async () => {
    lidarrAlbums = [album('wanted-1', true)];
    await lidarrClient.wantedAlbumIds('artist-1');
    await lidarrClient.wantedAlbumIds('artist-1');
    expect(lidarrClient.client.get).toHaveBeenCalledTimes(1);
    now += 61_000;
    await lidarrClient.wantedAlbumIds('artist-1');
    expect(lidarrClient.client.get).toHaveBeenCalledTimes(2);
  });

  test('an artist Lidarr never lists albums for is looked at again a few times, then left alone', async () => {
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await metaHandler.imagesDue('artist-1'));
    expect(answers).toEqual([true, true, true, false, false, false]);
    // once Lidarr lists albums the artist is decided and the count starts over
    lidarrAlbums = [album('wanted-1', true)];
    expect(await metaHandler.imagesDue('artist-1')).toBe(true);
  });

  test('an artist Lidarr lists albums for, none of them wanted, is not due', async () => {
    lidarrAlbums = [album('unmonitored', false)];
    expect(await metaHandler.imagesDue('artist-1')).toBe(false);
    await imagesOnlyJob();
    expect(queued()).toEqual([]);
  });

  test('an undecided artist whose albums all have images is not due', async () => {
    backgroundJobQueue.albumsNeedingImages.mockResolvedValue([]);
    expect(await metaHandler.imagesDue('artist-1')).toBe(false);
  });
});
