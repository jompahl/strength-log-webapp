const { test } = require('node:test');
const assert = require('node:assert/strict');
let locked = false;
let calls = [];
let failProvider = false;
const db = {
  async rpc() { return { data: !locked }; },
  from(table) {
    const query = {
      upsert(data) { calls.push({ table, data }); return this; },
      update(data) { calls.push({ table, release: data }); return this; },
      eq() { return this; },
      then(resolve) { resolve({ error: null }); },
    };
    return query;
  },
};
for (const [name, exports] of Object.entries({
  '../api/_supabase': { serverClient: () => db },
  '../api/_oura': {
    usableToken: async () => ({ accessToken: 'test' }),
    fetchDailyActivity: async () => {
      if (failProvider) throw new Error('provider failed');
      return [{ day: '2026-12-12', total_calories: 0, active_calories: null, steps: 0, score: 0 }];
    },
  },
  '../api/_withings': {},
})) {
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}
const { syncProvider } = require('../api/_health-sync');
test('concurrent sync is rejected before contacting the provider', async () => {
  locked = true;
  calls = [];
  await assert.rejects(syncProvider('user', 'oura'), /already in progress/);
  assert.equal(calls.length, 0);
  locked = false;
});
test('sync preserves null and zero values and releases its lease', async () => {
  calls = [];
  await syncProvider('user', 'oura');
  const row = calls.find(c => c.table === 'oura_daily').data[0];
  assert.equal(row.total_burn, 0);
  assert.equal(row.active_cal, null);
  assert.equal(row.activity_score, 0);
  assert.ok(calls.some(c => c.release?.lease_id === null));
});
test('failure leaves last successful sync untouched and releases the lease', async () => {
  calls = [];
  failProvider = true;
  await assert.rejects(syncProvider('user', 'oura'));
  const failure = calls.find(c => c.data?.error_code);
  assert.equal(Object.hasOwn(failure.data, 'last_success_at'), false);
  assert.ok(calls.some(c => c.release?.lease_id === null));
});
