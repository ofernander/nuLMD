// A failed Fanart lookup is told apart: a transient one fails the image job so it is retried, a permanent one is recorded
// as checked so the album is not due on every request (each due request queues a run, which ends in a Lidarr refresh and
// so in another request).
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));
jest.mock('axios', () => ({ get: jest.fn() }));

const axios = require('axios');
const database = require('../server/sql/database');
const BaseProvider = require('../server/providers/base');
const FanartProvider = require('../server/providers/fanart');
const backgroundJobQueue = require('../server/lib/backgroundJobQueue');

const axiosError = props => Object.assign(new Error('axios failure'), props);
const fanartFailure = async error => {
  axios.get.mockRejectedValueOnce(error);
  return new FanartProvider({ apiKey: 'k' }).getAlbumImages('rg-1').then(() => null, err => err);
};
const checkRecorded = () => database.query.mock.calls.some(c => /SET images_checked_at = NOW\(\)/.test(c[0]));

beforeEach(() => { jest.clearAllMocks(); database.query.mockResolvedValue({ rows: [] }); });

describe('Fanart failures', () => {
  test.each([
    ['a timeout', { code: 'ECONNABORTED', request: {}, message: 'timeout of 10000ms exceeded' }],
    ['ETIMEDOUT', { code: 'ETIMEDOUT', request: {} }],
    ['a reset connection', { code: 'ECONNRESET', request: {} }],
    ['a 429', { response: { status: 429 }, message: 'Request failed with status code 429' }],
    ['a 500', { response: { status: 500 }, message: 'Request failed with status code 500' }],
    ['a 503', { response: { status: 503 }, message: 'Request failed with status code 503' }],
  ])('%s is retryable', async (_, props) => {
    expect(BaseProvider.isRetryableError(await fanartFailure(axiosError(props)))).toBe(true);
  });

  test.each([
    ['a 401', { response: { status: 401 } }],
    ['a 403', { response: { status: 403 } }],
    ['a 400', { response: { status: 400 } }],
  ])('%s is not retryable', async (_, props) => {
    const err = await fanartFailure(axiosError(props));
    expect(err).toBeInstanceOf(Error);
    expect(BaseProvider.isRetryableError(err)).toBe(false);
  });

  test('a 404 is an answer: no images', async () => {
    axios.get.mockRejectedValueOnce(axiosError({ response: { status: 404 } }));
    await expect(new FanartProvider({ apiKey: 'k' }).getAlbumImages('rg-1')).resolves.toEqual([]);
  });
});

describe('recording the image check', () => {
  const transient = new Error('Fanart: Service unavailable (503)');
  const permanent = new Error('Request failed with status code 401');

  test('a transient failure with a type still missing fails the job and records nothing', async () => {
    await expect(backgroundJobQueue._recordImageCheck('release_groups', 'rg-1', [transient], 1)).rejects.toThrow('image provider failed');
    expect(checkRecorded()).toBe(false);
  });

  test('a permanent failure is recorded, so the album is not due again', async () => {
    await backgroundJobQueue._recordImageCheck('release_groups', 'rg-1', [permanent], 1);
    expect(checkRecorded()).toBe(true);
  });

  test('every provider answering is recorded', async () => {
    await backgroundJobQueue._recordImageCheck('release_groups', 'rg-1', [], 1);
    expect(checkRecorded()).toBe(true);
  });
});

describe('an image job that runs out of attempts', () => {
  const failWith = async row => {
    database.query.mockResolvedValueOnce({ rows: [row] });
    await backgroundJobQueue.failJob(7, 'Fanart: Service unavailable (503)');
  };

  test('records the album as checked', async () => {
    await failWith({ status: 'failed', attempts: 5, max_attempts: 5, job_type: 'fetch_album_images', entity_mbid: 'rg-1' });
    expect(database.query).toHaveBeenLastCalledWith(expect.stringMatching(/UPDATE release_groups SET images_checked_at/), ['rg-1']);
  });

  test('records the artist as checked', async () => {
    await failWith({ status: 'failed', attempts: 5, max_attempts: 5, job_type: 'fetch_artist_images', entity_mbid: 'ar-1' });
    expect(database.query).toHaveBeenLastCalledWith(expect.stringMatching(/UPDATE artists SET images_checked_at/), ['ar-1']);
  });

  test('records nothing while attempts remain', async () => {
    await failWith({ status: 'pending', attempts: 2, max_attempts: 5, job_type: 'fetch_album_images', entity_mbid: 'rg-1' });
    expect(checkRecorded()).toBe(false);
  });

  test('records nothing for another job type', async () => {
    await failWith({ status: 'failed', attempts: 5, max_attempts: 5, job_type: 'fetch_album_wiki', entity_mbid: 'rg-1' });
    expect(checkRecorded()).toBe(false);
  });
});
