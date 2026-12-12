const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hashKey, bearer, freshness } = require('../api/_reader');
test('reader authentication accepts only the dedicated header token', () => {
  const key = 'athlete_' + 'a'.repeat(43);
  assert.equal(bearer({ headers: { authorization: 'Bearer ' + key } }), key);
  assert.equal(bearer({ headers: {}, query: { token: key } }), null);
  assert.equal(bearer({ headers: { authorization: 'Bearer supabase-token' } }), null);
  assert.equal(hashKey(key).length, 64);
  assert.notEqual(hashKey(key), hashKey(key + 'x'));
});
test('freshness distinguishes absent and stale synchronization', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.equal(freshness(null, now), 'missing');
  assert.equal(freshness('2026-12-12T06:00:00Z', now), 'fresh');
  assert.equal(freshness('2026-12-01T06:00:00Z', now), 'stale');
});
