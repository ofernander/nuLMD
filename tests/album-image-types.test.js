// ALBUM_IMAGE_TYPES / images.albumTypes: which album image types are fetched
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const config = require('../server/lib/config');
const database = require('../server/sql/database');
const backgroundJobQueue = require('../server/lib/backgroundJobQueue');
const { registry } = require('../server/lib/providerRegistry');

beforeEach(() => {
  delete process.env.ALBUM_IMAGE_TYPES;
  config.config = {};
  database.query.mockReset();
  jest.restoreAllMocks();
});

test('album types Cover fetches no disc image', async () => {
  process.env.ALBUM_IMAGE_TYPES = 'Cover';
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

test('the default fetches both types', () => {
  expect(backgroundJobQueue.albumImageTypes()).toEqual(['Cover', 'Disc']);
});

test('the environment variable overrides config.yml, and an empty one counts as unset', () => {
  config.config = { images: { albumTypes: ['Cover'] } };
  expect(backgroundJobQueue.albumImageTypes()).toEqual(['Cover']);
  process.env.ALBUM_IMAGE_TYPES = 'Cover,Disc';
  expect(backgroundJobQueue.albumImageTypes()).toEqual(['Cover', 'Disc']);
  process.env.ALBUM_IMAGE_TYPES = ' ';
  expect(backgroundJobQueue.albumImageTypes()).toEqual(['Cover']);
});

test('an unknown type list falls back to both', () => {
  process.env.ALBUM_IMAGE_TYPES = 'Back';
  expect(backgroundJobQueue.albumImageTypes()).toEqual(['Cover', 'Disc']);
});
