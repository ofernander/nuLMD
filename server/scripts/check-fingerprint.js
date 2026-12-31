// node --test server/scripts/check-fingerprint.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { search } = require('../lib/fingerprint');

const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
function fixture() {
  const rows = [], calls = [], blocked = new Set();
  const mb = { async getSearch(path, params) {
    assert.equal(path, '/release');
    calls.push(params.recording);
    return { releases: [] };
  } };
  const deps = {
    proxy: { remember: (_, fn) => fn() },
    database: { query: async () => ({ rows }) },
    registry: { getProvider: () => ({ onlyMusicBrainz: () => mb }) },
    blocklist: { UUID: /^[a-f0-9-]{36}$/i, isBlocked: (_, key) => blocked.has(key) },
    metaHandler: { ensureAlbum: async key => ({ formatted: { id: key, releases: [{}] } }) },
    logger: { warn() {} }
  };
  function local(recording, group) {
    rows.push({ recording_mbid: id(recording), release_id: id(group + 100), group_id: id(group), complete: true });
  }
  return { rows, calls, blocked, mb, deps, local, run: body => search(body, deps) };
}

test('empty and invalid inputs never reach the database', async () => {
  const { run, deps } = fixture();
  deps.database.query = assert.fail;
  assert.deepEqual(await run([]), []);
  for (const body of [{}, null, [null], ['bad'], Array(501).fill(id(1))]) {
    await assert.rejects(run(body), { status: 400 });
  }
});

test('local overlap outranks duplicate editions without network calls', async () => {
  const f = fixture();
  f.local(1, 3); f.local(1, 3); f.local(1, 4); f.local(2, 4);
  assert.deepEqual((await f.run([id(1), id(2)])).map(x => x.id), [id(4), id(3)]);
  assert.deepEqual(f.calls, []);
});

test('browse only unique misses, ignore blocked groups and cap cold albums', async () => {
  const f = fixture();
  f.local(1, 3);
  f.blocked.add(id(4));
  f.mb.getSearch = async (_, { recording }) => {
    f.calls.push(recording);
    return { releases: [4, 5, 6, 7].map(n => ({ id: id(n + 100), 'release-group': { id: id(n) } })) };
  };
  const result = await f.run([id(1), id(2), id(2)]);
  assert.deepEqual(f.calls, [id(2)]);
  assert.deepEqual(result.map(x => x.id), [id(3), id(5), id(6)]);
});

test('no hits stop at the browse budget', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(Array.from({ length: 20 }, (_, n) => id(n))), []);
  assert.equal(f.calls.length, 6);
});

test('provider error keeps local answers and distinguishes outages from no hits', async () => {
  const f = fixture();
  f.mb.getSearch = async () => { throw new Error('offline'); };
  await assert.rejects(f.run([id(2)]), { status: 503 });
  f.local(1, 3);
  assert.equal((await f.run([id(1), id(2)]))[0].id, id(3));
});

test('one failed album does not discard the remaining candidates', async () => {
  const f = fixture();
  f.local(1, 3); f.local(1, 4);
  f.deps.metaHandler.ensureAlbum = async key => {
    if (key === id(3)) throw new Error('incomplete');
    return { formatted: { id: key, releases: [{}] } };
  };
  assert.deepEqual((await f.run([id(1)])).map(x => x.id), [id(4)]);
});

test('a slow browse cannot hold cached results indefinitely', async () => {
  const f = fixture();
  f.local(1, 3);
  f.mb.getSearch = () => new Promise(() => {});
  const result = await search([id(1), id(2)], f.deps, 10);
  assert.equal(result[0].id, id(3));
});

test('a repeated miss reuses the search cache', async () => {
  const f = fixture();
  const cache = new Map();
  f.deps.proxy.remember = async (key, fn) => {
    if (!cache.has(key)) cache.set(key, await fn());
    return cache.get(key);
  };
  await f.run([id(1)]);
  await f.run([id(1)]);
  assert.deepEqual(f.calls, [id(1)]);
});
