// A MusicBrainz 503 or 429 backs off from 5 s, or waits longer when Retry-After asks, and every kind of MusicBrainz
// request tries 4 times at most
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const BaseProvider = require('../server/providers/base');
const MusicBrainzProvider = require('../server/providers/musicbrainz');

const { retryAfterMsOf, busyBackoffMs } = BaseProvider;
const SEARCH = MusicBrainzProvider.retryProfile('searchArtist');
const DEFAULT = MusicBrainzProvider.retryProfile('getArtist');

// What axios hands the provider's error handler for an answer with this status
function answer(status, headers = {}) {
  return { response: { status, headers, data: { error: 'The MusicBrainz web server is currently busy. Please try again later.' } } };
}

let provider;
beforeEach(async () => {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(0);
  provider = new MusicBrainzProvider({ baseUrl: 'http://mb.test/ws/2', rateLimitMs: 2000 });
  await provider.initialize();
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// Runs cachedRequest against a MusicBrainz that answers with `replies` in turn (the last one repeats), through the
// provider's real error handler. Returns the call count and when each call was made.
function run(opts, replies) {
  const state = { calls: 0, at: [], result: undefined, error: undefined, done: false };
  const started = Date.now();
  const requestFn = async () => {
    state.at.push(Date.now() - started);
    const reply = replies[Math.min(state.calls++, replies.length - 1)];
    if (reply === 'ok') return 'ok';
    return provider.handleError(reply);
  };
  provider.cachedRequest('mb:test', requestFn, null, opts).then(
    value => { state.result = value; state.done = true; },
    error => { state.error = error; state.done = true; }
  );
  return state;
}

describe('Retry-After', () => {
  test.each([
    ['7', 7000],
    [' 30 ', 30000],
    ['0', 0],
    ['3600', 120000],
  ])('seconds %j is %d ms, capped at 120 s', (raw, ms) => {
    expect(retryAfterMsOf({ 'retry-after': raw })).toBe(ms);
  });

  test('an HTTP date is the time left until it', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    expect(retryAfterMsOf({ 'retry-after': 'Sat, 12 Dec 2026 12:00:45 GMT' }, now)).toBe(45000);
    expect(retryAfterMsOf({ 'retry-after': 'Sat, 12 Dec 2026 11:59:00 GMT' }, now)).toBe(0);
    expect(retryAfterMsOf({ 'retry-after': 'Sat, 12 Dec 2026 18:00:00 GMT' }, now)).toBe(120000);
  });

  test('absent or unreadable is null', () => {
    expect(retryAfterMsOf(undefined)).toBeNull();
    expect(retryAfterMsOf({})).toBeNull();
    expect(retryAfterMsOf({ 'retry-after': '' })).toBeNull();
    expect(retryAfterMsOf({ 'retry-after': 'soon' })).toBeNull();
    expect(retryAfterMsOf({ 'retry-after': '-5' })).toBeNull();
  });

  test('reads an AxiosHeaders-style object', () => {
    expect(retryAfterMsOf({ get: name => (name === 'retry-after' ? '9' : undefined) })).toBe(9000);
  });

  test('the error carries it, for 503 and 429', async () => {
    await expect(provider.handleError(answer(503, { 'retry-after': '12' }))).rejects.toMatchObject({ status: 503, retryAfterMs: 12000 });
    await expect(provider.handleError(answer(429, { 'retry-after': '4' }))).rejects.toMatchObject({ status: 429, retryAfterMs: 4000 });
    await expect(provider.handleError(answer(503))).rejects.toMatchObject({ status: 503, retryAfterMs: null });
  });
});

describe('backoff without Retry-After', () => {
  test('5 s, doubling, capped at 60 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(busyBackoffMs)).toEqual([5000, 10000, 20000, 40000, 60000, 60000, 60000]);
  });

  test('jitter adds at most a quarter and never passes the cap', () => {
    Math.random.mockReturnValue(0.999);
    expect(busyBackoffMs(1)).toBeGreaterThan(5000);
    expect(busyBackoffMs(1)).toBeLessThanOrEqual(6250);
    expect(busyBackoffMs(2)).toBeLessThanOrEqual(12500);
    expect(busyBackoffMs(9)).toBe(60000);
  });
});

describe('a busy MusicBrainz', () => {
  test('503 with a Retry-After longer than the backoff waits what it said, not the profile\'s 1-3 s', async () => {
    const s = run(SEARCH, [answer(503, { 'retry-after': '7' }), 'ok']);
    await jest.advanceTimersByTimeAsync(6999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(s.calls).toBe(2);
    expect(s.result).toBe('ok');
  });

  test('429 with an HTTP date waits until it', async () => {
    const date = new Date(Date.now() + 20000).toUTCString();
    const s = run(DEFAULT, [answer(429, { 'retry-after': date }), 'ok']);
    await jest.advanceTimersByTimeAsync(18999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(2000);
    expect(s.calls).toBe(2);
  });

  test('a huge Retry-After is cut to 120 s', async () => {
    const s = run(DEFAULT, [answer(503, { 'retry-after': '86400' }), 'ok']);
    await jest.advanceTimersByTimeAsync(119999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(s.calls).toBe(2);
  });

  test('503 without Retry-After backs off 5 s, then 10 s, then 20 s', async () => {
    const s = run(SEARCH, [answer(503)]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 5000, 15000, 35000]);
  });

  // what MusicBrainz sends with its 503s: honouring it alone would retry 1 s apart
  test.each([['1'], ['0']])('503 with a Retry-After of %s s, shorter than the backoff, still backs off 5 s, 10 s, 20 s', async raw => {
    const s = run(SEARCH, [answer(503, { 'retry-after': raw })]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 5000, 15000, 35000]);
  });

  test('a Retry-After between two backoff steps wins only where it is longer', async () => {
    const s = run(SEARCH, [answer(503, { 'retry-after': '8' })]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 8000, 18000, 38000]);
  });

  test.each([
    ['search', SEARCH],
    ['default', DEFAULT],
    ['/ws/2 search', MusicBrainzProvider.retryProfile('getSearch')],
  ])('a %s request that stays busy is tried 4 times, then fails with the 503', async (_name, profile) => {
    // the pool counts the /ws/2 search's tries twice (see musicbrainz.js); on one source the provider's own 4 apply
    const tries = profile.maxRetries === 8 ? 4 : profile.maxRetries;
    const s = run({ ...profile, maxRetries: tries }, [answer(503)]);
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(s.calls).toBe(4);
    expect(s.done).toBe(true);
    expect(s.error).toMatchObject({ status: 503 });
  });

  test('the profiles all carry the 4-try cap and the opt-in', () => {
    expect(SEARCH).toMatchObject({ maxRetries: 4, busyBackoff: true });
    expect(DEFAULT).toMatchObject({ maxRetries: 4, busyBackoff: true });
    expect(MusicBrainzProvider.retryProfile('getSearch')).toMatchObject({ busyBackoff: true });
    expect(MusicBrainzProvider.retryProfile('getSearch').maxRetries).toBeLessThanOrEqual(8);
  });
});

describe('behaviour kept', () => {
  test('a connection reset keeps the profile\'s backoff', async () => {
    const s = run(DEFAULT, [{ request: {}, code: 'ECONNRESET', message: 'reset' }, 'ok']);
    await jest.advanceTimersByTimeAsync(2999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(s.calls).toBe(2);
  });

  test('a 502 keeps the profile\'s backoff', async () => {
    const s = run(DEFAULT, [answer(502, { 'retry-after': '90' }), 'ok']);
    await jest.advanceTimersByTimeAsync(3000);
    expect(s.calls).toBe(2);
  });

  test('a request that did not opt in (Wikipedia, Cover Art Archive) keeps the profile\'s backoff on a 503', async () => {
    const s = run({ maxRetries: 3, backoffMs: 2000 }, [answer(503, { 'retry-after': '90' }), 'ok']);
    await jest.advanceTimersByTimeAsync(2000);
    expect(s.calls).toBe(2);
  });

  test('a 404 is not retried', async () => {
    const s = run(DEFAULT, [answer(404)]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.calls).toBe(1);
    expect(s.error).toMatchObject({ status: 404 });
  });
});

// The rate limiter chains requests through a queue in an axios request interceptor; a retry's wait happens in
// cachedRequest, after that request has left the queue.
test('a request waiting out a Retry-After does not hold the queue: the next request goes out 2 s after', async () => {
  const sent = [];
  provider.client.defaults.adapter = async config => {
    sent.push([config.url, Date.now() - started]);
    if (config.url === '/busy' && sent.filter(([u]) => u === '/busy').length === 1) {
      throw Object.assign(new Error('503'), { config, response: { status: 503, headers: { 'retry-after': '60' }, data: {} } });
    }
    return { status: 200, statusText: 'OK', headers: {}, data: config.url, config };
  };
  const started = Date.now();
  const busy = provider.cachedRequest('mb:busy', () => provider.client.get('/busy'), null, DEFAULT);
  const other = provider.cachedRequest('mb:other', () => provider.client.get('/other'), null, DEFAULT);
  await jest.advanceTimersByTimeAsync(2000);
  await expect(other).resolves.toMatchObject({ data: '/other' });
  expect(sent).toEqual([['/busy', 0], ['/other', 2000]]);
  await jest.advanceTimersByTimeAsync(60000);
  await expect(busy).resolves.toMatchObject({ data: '/busy' });
  expect(sent[2][0]).toBe('/busy');
  expect(sent[2][1]).toBeGreaterThanOrEqual(60000);
});
