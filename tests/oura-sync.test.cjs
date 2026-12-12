const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Oura automatic sync waits six hours', async () => {
  const { ouraSyncDue } = await import('../src/ouraSync.mjs');
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(ouraSyncDue('2026-12-11T07:00:00Z', now), false);
  assert.equal(ouraSyncDue('2026-12-11T06:00:00Z', now), true);
  assert.equal(ouraSyncDue(null, now), true);
});

test('Oura fetches incremental days with an overlap and a 90-day cap', async () => {
  const { ouraLookbackDays } = await import('../src/ouraSync.mjs');
  const now = Date.parse('2026-12-11T12:00:00Z');
  assert.equal(ouraLookbackDays(null, now), 90);
  assert.equal(ouraLookbackDays('2026-12-11T06:00:00Z', now), 3);
  assert.equal(ouraLookbackDays('2026-12-01T12:00:00Z', now), 12);
  assert.equal(ouraLookbackDays('2025-01-01', now), 90);
});
