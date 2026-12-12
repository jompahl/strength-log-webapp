const { test } = require('node:test');
const assert = require('node:assert/strict');
const helperPath = require.resolve('../api/_supabase');
const { hashKey } = require('../api/_reader');
const token = 'athlete_' + 'a'.repeat(43);
let calls = [];
let currentKey;
let failRead = false;
const db = {
  from(table) {
    const filters = [];
    const query = {
      select() { return this; }, order() { return this; }, limit() { return this; },
      update() { return this; },
      eq(...args) { filters.push(args); return this; },
      is(...args) { filters.push(args); return this; },
      gte() { return this; },
      maybeSingle() { return this; },
      then(resolve) {
        calls.push({ table, filters });
        if (table === 'reader_keys') return resolve({ data: currentKey });
        if (failRead) return resolve({ error: new Error('private database details') });
        if (table === 'integration_sync') return resolve({ data: [] });
        return resolve({ data: [{ date: '2026-12-12', kg: 0 }] });
      },
    };
    return query;
  },
};
require.cache[helperPath] = { id: helperPath, filename: helperPath, loaded: true,
  exports: { serverClient: () => db, verifyUser: async () => ({ sub: 'account-A' }) } };
const handler = require('../api/frame-weights');
async function request(req) {
  const res = { code: 200, setHeader() {}, status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }, end() { return this; } };
  await handler(req, res);
  return res;
}
test('reader key scopes and owner constrain every returned dataset', async () => {
  calls = [];
  currentKey = { user_id: 'account-A', scopes: ['weights'], timezone: 'Europe/Stockholm' };
  const result = await request({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + token } });
  assert.equal(result.code, 200);
  assert.equal(result.body.oura_activity, undefined);
  assert.equal(result.body.weights.records[0].kg, 0);
  assert.equal(result.body.weights.last_successful_sync_at, null);
  assert.ok(calls.find(c => c.table === 'reader_keys').filters.some(([k,v]) => k === 'token_hash' && v === hashKey(token)));
  assert.ok(calls.filter(c => c.table !== 'reader_keys').every(c => c.filters.some(([k,v]) => k === 'user_id' && v === 'account-A')));
  assert.equal(calls.some(c => c.table === 'oura_daily'), false);
});
test('revoked or unknown keys and owner overrides are rejected', async () => {
  currentKey = null;
  assert.equal((await request({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + token } })).code, 401);
  assert.equal((await request({ method: 'GET', query: { user_id: 'account-B' }, headers: { authorization: 'Bearer ' + token } })).code, 401);
});
test('revocation is constrained to the verified account and private errors stay private', async () => {
  calls = [];
  await request({ method: 'POST', headers: {}, body: { action: 'revoke', id: 'foreign-key' } });
  assert.ok(calls[0].filters.some(([k,v]) => k === 'user_id' && v === 'account-A'));
  currentKey = { user_id: 'account-A', scopes: ['weights'] };
  failRead = true;
  const res = await request({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + token } });
  assert.equal(res.code, 503);
  assert.equal(JSON.stringify(res.body).includes('private'), false);
  failRead = false;
});
