// Run against a running nuLMD instance with Node 18 or later.
const assert = require('node:assert/strict');
const test = require('node:test');

const base = process.argv[2] || 'http://localhost:5001';
const since = Math.floor(Date.now() / 1000) - 86400;

for (const type of ['artist', 'album']) {
  test(`recent ${type} reports an incomplete change feed`, async () => {
    const response = await fetch(`${base}/recent/${type}?since=${since}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { limited: true, items: [] });
  });
}

test('unknown feeds still return 404', async () => {
  const response = await fetch(`${base}/recent/unknown`);
  assert.equal(response.status, 404);
});
