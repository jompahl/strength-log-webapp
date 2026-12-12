const { serverClient } = require('./_supabase');
const { randomUUID } = require('node:crypto');
const oura = require('./_oura');
const withings = require('./_withings');

async function syncProvider(sub, provider, { startDate, endDate } = {}) {
  const db = serverClient();
  const lease = randomUUID();
  const acquired = await db.rpc('acquire_health_sync', { p_user_id: sub, p_provider: provider, p_lease_id: lease });
  if (acquired.error) throw acquired.error;
  if (!acquired.data) throw new Error('Sync already in progress. Try again shortly.');
  const stamp = new Date().toISOString();
  const status = { user_id: sub, provider, last_attempt_at: stamp };
  try {
    const initial = await db.from('integration_sync').upsert(status);
    if (initial.error) throw initial.error;
    const token = await (provider === 'oura' ? oura : withings).usableToken(sub);
    if (!token) throw new Error('not_connected');
    let rows;
    if (provider === 'withings') {
      rows = await withings.fetchWeights(token.accessToken, { startDate: startDate || Math.floor(Date.now() / 1000) - 7 * 86400, endDate });
      await withings.mergeWeightsIntoCloud(sub, rows);
    } else {
      rows = await oura.fetchDailyActivity(token.accessToken, startDate || new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10), endDate || new Date().toISOString().slice(0, 10));
      const payload = rows.map(r => ({ user_id: sub, date: r.day,
        total_burn: r.total_calories ?? null, active_cal: r.active_calories ?? null,
        steps: r.steps ?? null, activity_score: r.score ?? null, synced_at: stamp }));
      if (payload.length) {
        const saved = await db.from('oura_daily').upsert(payload, { onConflict: 'user_id,date' });
        if (saved.error) throw saved.error;
      }
    }
    const saved = await db.from('integration_sync').upsert({ ...status, last_success_at: stamp, error_code: null });
    if (saved.error) throw saved.error;
    return rows;
  } catch (error) {
    await db.from('integration_sync').upsert({ ...status, error_code: 'provider_sync_failed' });
    throw error;
  } finally {
    await db.from('integration_sync').update({ lease_id: null, lease_until: null }).eq('user_id', sub).eq('provider', provider).eq('lease_id', lease);
  }
}
module.exports = { syncProvider };
