// A catalog run looks up again the images of an album that still has no cover, even when an earlier image job for it
// completed (queueJob would leave that job completed and the album without a cover)
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const backgroundJobQueue = require('../server/lib/backgroundJobQueue');
const metaHandler = require('../server/lib/metaHandler');
const lidarrClient = require('../server/lib/lidarrClient');
const { processJob } = require('../server/lib/jobProcessor');

test('the image job of an album without a cover is force-queued', async () => {
  jest.spyOn(backgroundJobQueue, 'hasAlbumImageProvider').mockReturnValue(true);
  jest.spyOn(backgroundJobQueue, 'hasArtistImageProvider').mockReturnValue(false);
  jest.spyOn(backgroundJobQueue, 'albumsNeedingWiki').mockResolvedValue([]);
  // 'bare' has no cover; 'covered' has one
  jest.spyOn(backgroundJobQueue, 'albumsNeedingImages').mockImplementation(async mbids => mbids.filter(m => m === 'bare'));
  jest.spyOn(backgroundJobQueue, 'isJobActive').mockResolvedValue(true);
  jest.spyOn(backgroundJobQueue, 'artistNeedsWiki').mockResolvedValue(false);
  jest.spyOn(metaHandler, 'getArtistReleaseGroups').mockResolvedValue(['bare', 'covered']);
  lidarrClient.enabled = false;
  const queued = jest.spyOn(backgroundJobQueue, 'queueJob').mockResolvedValue(1);
  const forced = jest.spyOn(backgroundJobQueue, 'forceQueueJob').mockResolvedValue(1);

  await processJob({ id: 9, job_type: 'fetch_artist_albums', entity_mbid: 'artist-1', metadata: { imagesOnly: true } });

  const imageJobs = calls => calls.filter(c => c[0] === 'fetch_album_images');
  expect(imageJobs(forced.mock.calls)).toEqual([['fetch_album_images', 'release_group', 'bare', 1, null, 9, 'artist-1']]);
  expect(imageJobs(queued.mock.calls)).toEqual([]);
});
