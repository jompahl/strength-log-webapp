const { randomBytes } = require('node:crypto');
const { verifyUser, serverClient } = require('./_supabase');
const { hashKey, bearer, freshness, SCOPES } = require('./_reader');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const db = serverClient();
    if (req.method === 'POST') {
      const user = await verifyUser(req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      const { action, scopes, id } = req.body || {};
      if (action === 'revoke') {
        const { error } = await db.from('reader_keys').update({ revoked_at: new Date().toISOString() }).eq('id', id).eq('user_id', user.sub);
        if (error) throw error;
        return res.json({ ok: true });
      }
      if (action === 'list') {
        const { data, error } = await db.from('reader_keys').select('id,scopes,created_at,revoked_at').eq('user_id', user.sub);
        if (error) throw error;
        return res.json({ keys: data });
      }
      if (action !== 'create' || !Array.isArray(scopes) || !scopes.length || scopes.some(s => !SCOPES.includes(s))) {
        return res.status(400).json({ error: 'Choose weights and/or oura_activity.' });
      }
      const key = 'athlete_' + randomBytes(32).toString('base64url');
      const { data, error } = await db.from('reader_keys').insert({ user_id: user.sub, token_hash: hashKey(key), scopes: [...new Set(scopes)] }).select('id').single();
      if (error) throw error;
      return res.json({ id: data.id, key });
    }
    if (req.method !== 'GET') return res.status(405).end();
    const token = bearer(req);
    if (!token || Object.keys(req.query || {}).some(k => k !== 'days')) return res.status(401).json({ error: 'Unauthorized' });
    const { data: key, error } = await db.from('reader_keys').select('user_id,scopes,timezone').eq('token_hash', hashKey(token)).is('revoked_at', null).maybeSingle();
    if (error) throw error;
    if (!key) return res.status(401).json({ error: 'Unauthorized' });
    const days = Number(req.query?.days || 90);
    if (!Number.isInteger(days) || days < 1 || days > 366) return res.status(400).json({ error: 'days must be 1–366' });
    const start = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const { data: sync, error: syncError } = await db.from('integration_sync').select('provider,last_success_at,last_attempt_at,error_code').eq('user_id', key.user_id);
    if (syncError) throw syncError;
    const result = { version: 1, generated_at: new Date().toISOString(), timezone: key.timezone };
    for (const scope of key.scopes) {
      const weight = scope === 'weights';
      const provider = weight ? 'withings' : 'oura';
      const status = sync.find(s => s.provider === provider);
      const { data, error: readError } = await db.from(weight ? 'weights' : 'oura_daily')
        .select(weight ? 'date,kg,source,measured_at' : 'date,total_burn,active_cal,steps,activity_score,synced_at')
        .eq('user_id', key.user_id).gte('date', start).order('date', { ascending: true }).limit(1000);
      if (readError) throw readError;
      result[scope] = { units: weight ? { kg: 'kg' } : { total_burn: 'kcal', active_cal: 'kcal', steps: 'count', activity_score: '0–100' },
        freshness: freshness(status?.last_success_at), last_successful_sync_at: status?.last_success_at || null,
        last_attempt_at: status?.last_attempt_at || null, sync_error: status?.error_code || null, records: data };
    }
    return res.json(result);
  } catch {
    return res.status(503).json({ error: 'Data service unavailable' });
  }
};
