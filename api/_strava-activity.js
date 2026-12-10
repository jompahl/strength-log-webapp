const SUPPORTED_SPORTS = new Map([
  ['Run', 'Run'],
  ['TrailRun', 'Run'],
  ['VirtualRun', 'Run'],
  ['Ride', 'Cycle'],
  ['MountainBikeRide', 'Cycle'],
  ['GravelRide', 'Cycle'],
  ['VirtualRide', 'Cycle'],
]);

function toCardioActivity(activity) {
  const kind = SUPPORTED_SPORTS.get(activity?.sport_type || activity?.type);
  const date = activity?.start_date_local?.slice(0, 10);
  if (!kind || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!Number.isSafeInteger(activity.id) || activity.id <= 0) return null;
  const { distance, moving_time: seconds } = activity;
  if (!Number.isFinite(distance) || distance < 0 || !Number.isFinite(seconds) || seconds <= 0) return null;
  const distanceKm = distance / 1000;
  const durationMin = seconds / 60;
  return {
    kind: 'cardio',
    source: 'strava',
    importId: `strava:${activity.id}`,
    date,
    activity: kind,
    distance_km: distanceKm,
    duration_min: durationMin,
    pace_min_km: distanceKm ? durationMin / distanceKm : null,
  };
}

module.exports = { toCardioActivity };
