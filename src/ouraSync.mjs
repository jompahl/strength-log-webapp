export const OURA_SYNC_INTERVAL = 6 * 60 * 60 * 1000;

export function ouraSyncDue(lastSync, now = Date.now()) {
  const timestamp = Date.parse(lastSync);
  return !Number.isFinite(timestamp) || now - timestamp >= OURA_SYNC_INTERVAL;
}

export function ouraLookbackDays(lastSync, now = Date.now()) {
  const timestamp = Date.parse(lastSync);
  if (!Number.isFinite(timestamp)) return 90;
  return Math.min(90, Math.max(3, Math.ceil(Math.max(0, now - timestamp) / 86400000) + 2));
}
