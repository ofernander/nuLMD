jest.mock('axios', () => ({}), { virtual: true });
jest.mock('../server/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../server/sql/database', () => ({ query: jest.fn() }));
jest.mock('../server/lib/config', () => ({}));
jest.mock('../server/lib/request', () => ({}));
jest.mock('../server/lib/providerRegistry', () => ({}));
jest.mock('../server/providers/base', () => ({}));
jest.mock('../server/lib/blocklist', () => ({}));

const { logger } = require('../server/lib/logger');
const db = require('../server/sql/database');
const client = require('../server/lib/lidarrClient');
const queue = require('../server/lib/backgroundJobQueue');

const command = (body, status = 'started') => ({ name: 'RefreshArtist', body, status });
const catalog = { lidarr_stage1_triggered: true };
const both = { ...catalog, lidarr_refresh_triggered: true };
const artist = { root_artist_mbid: 'artist', id: '700' };
const payload = data => ({ data });
let get, post;
beforeEach(() => {
  jest.resetAllMocks();
  get = jest.fn().mockResolvedValue(payload([]));
  post = jest.fn().mockResolvedValue(payload({ id: 15, status: 'queued' }));
  client.client = { get, post };
  client.enabled = true;
  client.artistMap = new Map([['artist', { id: 42 }]]);
  client.lastMapRefresh = Date.now();
  queue.callbackCursor = '0';
  queue.nextExpiryCheck = null;
});

describe('Lidarr submission guard', () => {
  test.each([
    ['queued single', [command({ artistId: 42 }, 'queued')]],
    ['manual multi', [command({ artistIds: [22, 42, 11] })]],
    ['all artists', [command({ artistIds: [] })]],
    ['scheduled', [command(undefined)]],
    ['unknown scope', [command({ artistIds: [null] })]],
    ['unknown state', [command({ artistIds: [24] }, 'unknown')]],
    ['top-level scope', [{ name: 'refreshArtist', status: 'started', artistId: 42 }]],
    ['incomplete response', [{ status: 'started' }]],
    ['not an array', { records: [] }],
    ['null entry', [null]]
  ])('defers %s', async (_, commands) => {
    get.mockResolvedValueOnce(payload(commands));
    expect(await client.refreshArtist(42)).toMatchObject({ success: false, deferred: true });
    expect(post).not.toHaveBeenCalled();
  });

  test('unrelated, terminal and different artist commands do not block', async () => {
    get.mockResolvedValueOnce(payload([
      command({ artistIds: [7] }), command({}, 'completed'), command({}, 'failed'),
      { name: 'RefreshMonitoredDownloads', status: 'started' }
    ]));
    expect(await client.refreshArtist(42)).toEqual({ success: true, commandId: 15 });
    expect(get).toHaveBeenCalledWith('/command');
    expect(post).toHaveBeenCalledWith('/command', { name: 'RefreshArtist', artistIds: [42] });
  });

  test('only one in-flight submission for the same artist', async () => {
    const first = client.refreshArtist(42);
    expect((await client.refreshArtist(42)).deferred).toBe(true);
    expect((await first).success).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
  });

  test('unknown state and ambiguous POST are retriable, with another check before retry', async () => {
    get.mockRejectedValueOnce(new Error('offline'));
    expect((await client.refreshArtist(42)).deferred).toBe(true);
    post.mockRejectedValueOnce(new Error('timeout'));
    expect((await client.refreshArtist(42)).success).toBe(false);
    get.mockResolvedValueOnce(payload([command({ artistIds: [42] })]));
    expect((await client.refreshArtist(42)).deferred).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect((await client.refreshArtist(42)).success).toBe(true);
  });

  test.each([{}, { id: 33, status: 'failed' }])('no false acknowledgment of %j', async data => {
    post.mockResolvedValueOnce(payload(data));
    expect((await client.refreshArtist(42)).success).toBe(false);
  });
});

// Simulate durable snapshots and acknowledgment independently from command state.
function store(metadata) {
  const job = { ...artist, metadata, generation: '2026-01-01 00:00:00.000001+00', status: 'completed' };
  db.query.mockImplementation(async (sql, params) => {
    if (sql.includes('AS expired')) return { rows: [] };
    if (sql.includes('ORDER BY (id')) return { rows: [artist] };
    if (sql.includes('AS generation')) return { rows: [{ ...job, metadata: { ...job.metadata } }] };
    if (sql.includes('RETURNING id')) {
      expect(sql).toMatch(/id = \$1 AND started_at IS NOT DISTINCT FROM \$3/);
      const [id, patch, generation] = params;
      if (id !== job.id || generation !== job.generation) return { rows: [] };
      Object.assign(job.metadata, JSON.parse(patch));
      return { rows: [{ id }] };
    }
    throw new Error('Unexpected query');
  });
  return job;
}

describe('durable retry', () => {
  test('bulk conflict, restart and one combined POST after idle', async () => {
    const job = store({ ...both });
    get.mockResolvedValueOnce(payload([command({ artistIds: [1, 42] })]));
    await queue._deliverCallback(artist.id);
    expect(post).not.toHaveBeenCalled();
    expect(job.metadata).toEqual(both);
    // A fresh queue has only the pending flags from the database.
    const restarted = new queue.constructor();
    await restarted.reconcilePendingRefreshes();
    expect(post).toHaveBeenCalledTimes(1);
    expect(job.metadata).toMatchObject({
      lidarr_stage1_delivered: true, lidarr_refresh_delivered: true,
      lidarr_stage1_command: 15, lidarr_refresh_command: 15
    });
  });

  test('a final stage that arrives during a catalog POST still needs delivery', async () => {
    const job = store({ ...catalog });
    post.mockImplementationOnce(async () => {
      job.metadata.lidarr_refresh_triggered = true;
      await queue._deliverCallback(artist.id);
      return payload({ id: 14 });
    });
    await queue._deliverCallback(artist.id);
    expect(job.metadata.lidarr_stage1_command).toBe(14);
    expect(job.metadata.lidarr_refresh_delivered).toBeUndefined();
    await queue.reconcilePendingRefreshes();
    expect(job.metadata.lidarr_refresh_command).toBe(15);
    expect(job.metadata.lidarr_stage1_command).toBe(14);
    expect(post).toHaveBeenCalledTimes(2);
  });

  test('old response cannot acknowledge a new generation of the same job', async () => {
    const job = store({ ...both });
    post.mockImplementationOnce(async () => {
      job.generation = '2026-01-01 00:00:00.000002+00';
      return payload({ id: 14 });
    });
    await queue._deliverCallback(artist.id);
    expect(job.metadata).toEqual(both);
  });

  test('concurrent sweeps share the exclusion and rotate past a blocked page', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({ id: String(i + 1), root_artist_mbid: 'busy' }));
    client.artistMap.set('busy', { id: 2 });
    const job = store({ ...both });
    db.query.mockResolvedValueOnce({ rows: page });
    get.mockResolvedValueOnce(payload([command({ artistIds: [2] })]));
    await Promise.all([queue.reconcilePendingRefreshes(), queue.reconcilePendingRefreshes()]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    await queue.reconcilePendingRefreshes();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('ORDER BY (id <= $1)'), ['50']);
    expect(job.metadata.lidarr_refresh_delivered).toBe(true);
  });

  test('fresh busy state after an idle snapshot prevents POST', async () => {
    const job = store({ ...both });
    get.mockResolvedValueOnce(payload([])).mockResolvedValueOnce(payload([command({})]));
    await queue.reconcilePendingRefreshes();
    expect(job.metadata).toEqual(both);
    expect(post).not.toHaveBeenCalled();
  });

  test('missing artist and disabled client remain undelivered', async () => {
    const job = store({ ...both });
    client.enabled = false;
    await queue.reconcilePendingRefreshes();
    expect(db.query).not.toHaveBeenCalled();
    client.enabled = true;
    client.artistMap.clear();
    await queue.reconcilePendingRefreshes();
    expect(get).toHaveBeenCalledWith('/artist');
    expect(post).not.toHaveBeenCalled();
    expect(job.metadata).toEqual(both);
  });

  test('warn on expiry and exclude expired rows from automatic replay', async () => {
    db.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ ...artist, expired: true }] });
    await queue.reconcilePendingRefreshes();
    expect(db.query.mock.calls[0][0]).toContain("NOW() - INTERVAL '24 hours'");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('expired'));
    expect(post).not.toHaveBeenCalled();
  });

  test('retention protects callbacks that have yet to be delivered', async () => {
    db.query.mockResolvedValue({ rows: [] });
    await queue._cleanupOldJobs();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("NOW() - INTERVAL '24 hours'"), [true]);
  });
});

test('manual route explicitly requests a retry and never writes a durable job', async () => {
  const router = { post: jest.fn(), get: jest.fn(), put: jest.fn(), delete: jest.fn(), use: jest.fn() };
  jest.doMock('express', () => ({ Router: () => router }), { virtual: true });
  jest.doMock('multer', () => Object.assign(() => ({ single: jest.fn() }), { memoryStorage: jest.fn() }), { virtual: true });
  jest.doMock('../server/lib/mbWs/keyRoutes', () => ({ createKeyRouter: jest.fn() }));
  jest.doMock('../server/lib/mbSources', () => ({}));
  jest.doMock('../server/lib/metaHandler', () => ({}));
  jest.doMock('../server/lib/metadataClear', () => ({}));
  jest.doMock('../server/lib/lidarr', () => ({}));
  require('../server/lib/routes');
  const [, handler] = router.post.mock.calls.find(([path]) => path === '/lidarr/refresh/:mbid');
  get.mockResolvedValueOnce(payload([command({ artistId: 42 })]));
  const res = { json: jest.fn() };
  await handler({ params: { mbid: 'artist' } }, res, err => { throw err; });
  expect(res.json).toHaveBeenCalledWith({
    success: false, deferred: true, error: expect.stringContaining('Retry manually')
  });
  expect(post).not.toHaveBeenCalled();
  expect(db.query).not.toHaveBeenCalled();
});
