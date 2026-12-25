// A MusicBrainz 503 or 429 backs off from 5 s, or waits longer when Retry-After asks, and every kind of MusicBrainz
// request tries 4 times at most. A search (someone is waiting) backs off 1-3 s and waits 8 s in all. With several
// sources the source pool does the waiting, and gets at least the calls and the waiting a single source gets.
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));

const BaseProvider = require('../server/providers/base');
const { SourcePool, PoolSource } = require('../server/lib/sourcePool');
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
    expect([1, 2, 3, 4, 5, 6, 7].map(n => busyBackoffMs(n))).toEqual([5000, 10000, 20000, 40000, 60000, 60000, 60000]);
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
    const s = run(DEFAULT, [answer(503, { 'retry-after': '7' }), 'ok']);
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
    const s = run(DEFAULT, [answer(503)]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 5000, 15000, 35000]);
  });

  // what MusicBrainz sends with its 503s: honouring it alone would retry 1 s apart
  test.each([['1'], ['0']])('503 with a Retry-After of %s s, shorter than the backoff, still backs off 5 s, 10 s, 20 s', async raw => {
    const s = run(DEFAULT, [answer(503, { 'retry-after': raw })]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 5000, 15000, 35000]);
  });

  test('a Retry-After between two backoff steps wins only where it is longer', async () => {
    const s = run(DEFAULT, [answer(503, { 'retry-after': '8' })]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 8000, 18000, 38000]);
  });

  test.each([
    ['search', SEARCH],
    ['default', DEFAULT],
    ['/ws/2 search', MusicBrainzProvider.retryProfile('getSearch')],
  ])('a %s request that stays busy is tried 4 times, then fails with the 503', async (_name, profile) => {
    const s = run(profile, [answer(503)]);
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(s.calls).toBe(4);
    expect(s.done).toBe(true);
    expect(s.error).toMatchObject({ status: 503 });
  });

  test('the profiles all carry the 4-try cap and the opt-in, and a search has no more tries than a lookup', () => {
    const WS2 = MusicBrainzProvider.retryProfile('getSearch');
    for (const profile of [SEARCH, DEFAULT, WS2]) expect(profile).toMatchObject({ maxRetries: 4, busyBackoff: true });
    expect(WS2.maxRetries).toBeLessThanOrEqual(DEFAULT.maxRetries);
    expect(SEARCH.maxRetries).toBeLessThanOrEqual(DEFAULT.maxRetries);
  });
});

describe('a search that stays busy (someone is waiting)', () => {
  const WS2 = MusicBrainzProvider.retryProfile('getSearch');

  test.each([['Lidarr search', SEARCH], ['/ws/2 search', WS2]])('%s backs off 1 s, 2 s, 3 s: 6 s in all', async (_name, profile) => {
    const s = run(profile, [answer(503)]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.at).toEqual([0, 1000, 3000, 6000]);
  });

  test.each([['Lidarr search', SEARCH], ['/ws/2 search', WS2]])('%s with full jitter still waits under 8 s in all', async (_name, profile) => {
    Math.random.mockReturnValue(0.999);
    const s = run(profile, [answer(503)]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.calls).toBe(4);
    expect(s.at[3]).toBeLessThanOrEqual(8000);
  });

  test('a Retry-After that fits in the 8 s is waited', async () => {
    const s = run(SEARCH, [answer(503, { 'retry-after': '5' }), 'ok']);
    await jest.advanceTimersByTimeAsync(4999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(s.calls).toBe(2);
    expect(s.result).toBe('ok');
  });

  test.each([['Lidarr search', SEARCH], ['/ws/2 search', WS2]])('%s gives up at once on a Retry-After longer than the limit', async (_name, profile) => {
    const s = run(profile, [answer(503, { 'retry-after': '30' }), 'ok']);
    await jest.advanceTimersByTimeAsync(0);
    expect(s.done).toBe(true);
    expect(s.calls).toBe(1);
    expect(s.error).toMatchObject({ status: 503, retryAfterMs: 30000 });
  });

  test('a Retry-After bigger than what is left of the limit ends the search after the waits that did fit', async () => {
    const s = run(SEARCH, [answer(503, { 'retry-after': '3' })]);
    await jest.advanceTimersByTimeAsync(60000);
    // 3 s + 3 s waited, a third 3 s would pass 8 s
    expect(s.at).toEqual([0, 3000, 6000]);
    expect(s.error).toMatchObject({ status: 503 });
  });

  test('other errors keep the search\'s own backoff and do not count against the limit', async () => {
    const s = run(SEARCH, [{ request: {}, code: 'ECONNRESET', message: 'reset' }]);
    await jest.advanceTimersByTimeAsync(60000);
    expect(s.calls).toBe(4);
  });

  test('a background lookup keeps the long Retry-After, up to 120 s', async () => {
    const s = run(DEFAULT, [answer(503, { 'retry-after': '100' }), 'ok']);
    await jest.advanceTimersByTimeAsync(99999);
    expect(s.calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(s.result).toBe('ok');
  });
});

// With several sources the providers make one try each and the pool does the retrying and waiting.
// Sources that always answer 503; the pool's sleep is recorded, not waited.
describe('several sources', () => {
  function pool(types, { retryAfter } = {}) {
    const calls = { n: 0 };
    const sources = types.map((type, i) => {
      const provider = {
        supports: op => type === 'musicbrainz' || ['searchArtist', 'searchAlbum'].includes(op),
        call: async () => {
          calls.n++;
          return provider.fail();
        },
        fail: () => provider.handle(retryAfter === undefined ? answer(503) : answer(503, { 'retry-after': String(retryAfter) })),
        handle: reply => new MusicBrainzProvider({ baseUrl: 'http://mb.test/ws/2', rateLimitMs: 0 }).handleError(reply),
      };
      for (const op of ['getArtist', 'getRelease', 'searchArtist', 'searchAlbum', 'getSearch']) provider[op] = provider.call;
      return new PoolSource({ id: `s${i}`, type, url: `u${i}`, rateLimitMs: 0 }, provider);
    });
    const waits = [];
    const p = new SourcePool(sources, { retryProfile: m => MusicBrainzProvider.retryProfile(m), sleep: async ms => { waits.push(ms); } });
    return { p, calls, waits, sources };
  }
  const total = waits => waits.reduce((a, b) => a + b, 0);

  // Numbers measured on main (6 calls and 18 s; 4 calls and 45 s) with the same fake sources
  test('2 MusicBrainz sources: a busy lookup gets at least main\'s 6 calls and 18 s of waiting', async () => {
    const { p, calls, waits } = pool(['musicbrainz', 'musicbrainz']);
    await expect(p.execute('getArtist', ['x'])).rejects.toMatchObject({ status: 503 });
    expect(calls.n).toBeGreaterThanOrEqual(6);
    expect(total(waits)).toBeGreaterThanOrEqual(18000);
    // and the same backoff as one source: 5 s, 10 s, 20 s
    expect(waits).toEqual([5000, 10000, 20000]);
    expect(calls.n).toBe(8);
  });

  test('1 MusicBrainz + 1 LMD upstream, a MusicBrainz-only lookup: at least main\'s 4 calls, and the same backoff as one source', async () => {
    const { p, calls, waits } = pool(['musicbrainz', 'lmd']);
    await expect(p.execute('getArtist', ['x'], { types: ['musicbrainz'] })).rejects.toMatchObject({ status: 503 });
    expect(calls.n).toBeGreaterThanOrEqual(4);
    // main waited 45 s here, but in steps of 3 s that were mostly spent waiting on its own open circuit (4 calls in
    // all); this is 5+10+20 s between 4 real calls, as for one source
    expect(waits).toEqual([5000, 10000, 20000]);
  });

  test('the pool honours Retry-After between rounds', async () => {
    const { p, waits } = pool(['musicbrainz', 'musicbrainz'], { retryAfter: 30 });
    await expect(p.execute('getArtist', ['x'])).rejects.toMatchObject({ status: 503 });
    expect(waits).toEqual([30000, 30000, 30000]);
  });

  test('a busy answer does not open the circuit of a source', async () => {
    const { p, sources } = pool(['musicbrainz', 'musicbrainz']);
    await expect(p.execute('getArtist', ['x'])).rejects.toBeDefined();
    for (const s of sources) {
      expect(s.breakerState()).toBe('closed');
      expect(s.failed).toBe(4);
    }
  });

  test('a source that is down (not busy) still opens its circuit, and the pool still ends', async () => {
    const { p, sources, calls } = pool(['musicbrainz', 'musicbrainz']);
    for (const s of sources) s.provider.fail = () => { throw new Error('MusicBrainz: Service unavailable (ECONNREFUSED)'); };
    await expect(p.execute('getArtist', ['x'])).rejects.toThrow('ECONNREFUSED');
    expect(sources.every(s => s.breakerState() !== 'closed')).toBe(true);
    expect(calls.n).toBeGreaterThanOrEqual(6);
  });

  test.each([['getSearch'], ['searchArtist']])('2 sources, %s: calls at least main\'s 6, waiting 6 s (never over the 8 s limit)', async op => {
    const { p, calls, waits } = pool(['musicbrainz', 'musicbrainz']);
    await expect(p.execute(op, ['x'])).rejects.toMatchObject({ status: 503 });
    expect(calls.n).toBeGreaterThanOrEqual(6);
    expect(waits).toEqual([1000, 2000, 3000]);
  });

  test('2 sources, a search that gets a long Retry-After gives up at once', async () => {
    const { p, calls, waits } = pool(['musicbrainz', 'musicbrainz'], { retryAfter: 30 });
    await expect(p.execute('getSearch', ['x'])).rejects.toMatchObject({ status: 503 });
    expect(calls.n).toBe(2);
    expect(waits).toEqual([]);
  });

  test('a search is never given more tries than a lookup', () => {
    for (const op of ['searchArtist', 'searchAlbum', 'getSearch']) {
      expect(MusicBrainzProvider.retryProfile(op).maxRetries).toBeLessThanOrEqual(MusicBrainzProvider.retryProfile('getArtist').maxRetries);
    }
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
