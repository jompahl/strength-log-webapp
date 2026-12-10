const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toCardioActivity } = require('../api/_strava-activity');

const activity = {
  id: 42, sport_type: 'Run', start_date_local: '2026-11-13T00:30:00Z',
  start_date: '2026-11-12T23:30:00Z', distance: 10000, moving_time: 2700,
};

test('imports a run using its local date, moving time and stable Strava ID', () => {
  assert.deepEqual(toCardioActivity(activity), {
    kind: 'cardio', source: 'strava', importId: 'strava:42', date: '2026-11-13',
    activity: 'Run', distance_km: 10, duration_min: 45, pace_min_km: 4.5,
  });
});

test('recognizes virtual rides and excludes other sports even with a legacy type', () => {
  assert.equal(toCardioActivity({ ...activity, sport_type: 'VirtualRide' }).activity, 'Cycle');
  for (const sport_type of ['Walk', 'Swim', 'WeightTraining']) {
    assert.equal(toCardioActivity({ ...activity, sport_type, type: 'Run' }), null);
  }
});

test('rejects invalid measurements and avoids an infinite pace for zero distance', () => {
  assert.equal(toCardioActivity({ ...activity, moving_time: 0 }), null);
  assert.equal(toCardioActivity({ ...activity, distance: -10 }), null);
  assert.equal(toCardioActivity({ ...activity, distance: 0 }).pace_min_km, null);
});
