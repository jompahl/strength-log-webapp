const { createHash } = require('node:crypto');
const SCOPES = ['weights', 'oura_activity'];
function hashKey(key) {
  return createHash('sha256').update(key).digest('hex');
}
function bearer(req) {
  return /^Bearer (athlete_[A-Za-z0-9_-]{43})$/.exec(req.headers?.authorization || '')?.[1] || null;
}
function freshness(success, now = Date.now()) {
  if (!success || !Number.isFinite(Date.parse(success))) return 'missing';
  return now - Date.parse(success) > 48 * 3600000 ? 'stale' : 'fresh';
}
module.exports = { hashKey, bearer, freshness, SCOPES };
