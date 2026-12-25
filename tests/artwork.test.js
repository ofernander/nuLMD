// The Cover Art Archive cover size setting (CAA_COVER_SIZE)
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));
jest.mock('axios');

const axios = require('axios');
const config = require('../server/lib/config');
const artwork = require('../server/lib/artwork');
const imageDownloader = require('../server/lib/imageDownloader');

beforeEach(() => {
  delete process.env.CAA_COVER_SIZE;
  config.config = {};
  artwork._reset();
  axios.get.mockReset();
});

function caa() {
  const CoverArtArchiveProvider = require('../server/providers/coverartarchive');
  return new CoverArtArchiveProvider({});
}

const FRONT = { types: ['Front'], image: 'https://archive/orig.jpg', thumbnails: { 250: 'https://archive/250.jpg', 1200: 'https://archive/1200.jpg' } };
const RECORD = { url: 'https://coverartarchive.org/release-group/rg-1/front-1200', entity_type: 'release_group', entity_mbid: 'rg-1', cover_type: 'Cover' };

const notFound = () => Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, headers: {} } });
const image = () => ({ status: 200, headers: { 'content-type': 'image/jpeg' }, data: Buffer.from('jpeg') });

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

test('the environment variable overrides config.yml, and an empty one counts as unset', () => {
  config.config = { providers: { coverartarchive: { size: '500' } } };
  expect(artwork.caaSize()).toBe('500');
  process.env.CAA_COVER_SIZE = '1200';
  expect(artwork.caaSize()).toBe('1200');
  process.env.CAA_COVER_SIZE = '';
  expect(artwork.caaSize()).toBe('500');
  config.config = {};
  expect(artwork.caaSize()).toBe('original');
});

test('caaOriginalUrl names the original of a sized front address only', () => {
  const base = 'https://coverartarchive.org/release-group/rg-1/front';
  for (const size of ['250', '500', '1200']) expect(artwork.caaOriginalUrl(`${base}-${size}`)).toBe(base);
  expect(artwork.caaOriginalUrl(base)).toBeNull();
  expect(artwork.caaOriginalUrl(`${base}-800`)).toBeNull();
  expect(artwork.caaOriginalUrl('https://archive/1200.jpg')).toBeNull();
});

test('a sized cover the archive has no file for is downloaded at the original size', async () => {
  axios.get.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(image());
  const { buffer } = await imageDownloader.downloadImage(RECORD);
  expect(axios.get.mock.calls.map(c => c[0])).toEqual([
    'https://coverartarchive.org/release-group/rg-1/front-1200',
    'https://coverartarchive.org/release-group/rg-1/front'
  ]);
  expect(buffer.toString()).toBe('jpeg');
});

test('the original is not asked for when the sized cover downloads', async () => {
  axios.get.mockResolvedValueOnce(image());
  await imageDownloader.downloadImage(RECORD);
  expect(axios.get).toHaveBeenCalledTimes(1);
});

test('when the original is missing too, the download fails after one extra request', async () => {
  axios.get.mockRejectedValue(notFound());
  await expect(imageDownloader.downloadImage(RECORD)).rejects.toThrow('404');
  expect(axios.get).toHaveBeenCalledTimes(2);
});

test('a failure other than 404 is not retried at the original size', async () => {
  axios.get.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 503, headers: {} } }));
  await expect(imageDownloader.downloadImage(RECORD)).rejects.toThrow('boom');
  expect(axios.get).toHaveBeenCalledTimes(1);
});

test('a 404 for another provider\'s URL is not retried', async () => {
  axios.get.mockRejectedValue(notFound());
  await expect(imageDownloader.downloadImage({ ...RECORD, url: 'https://example.com/a-1200.jpg' })).rejects.toThrow('404');
  expect(axios.get).toHaveBeenCalledTimes(1);
});
