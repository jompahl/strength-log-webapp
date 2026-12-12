const { timingSafeEqual } = require('node:crypto');
const { serverClient } = require('./_supabase');
const { syncProvider } = require('./_health-sync');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const expected = process.env.CRON_SECRET && Buffer.from('Bearer ' + process.env.CRON_SECRET);
  const actual = Buffer.from(req.headers.authorization || '');
  if (!expected || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return res.status(401).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();
  const { data, error } = await serverClient().from('user_integrations').select('user_id,provider').in('provider', ['oura', 'withings']);
  if (error) return res.status(503).end();
  const results = [];
  for (const row of data) {
    try { await syncProvider(row.user_id, row.provider); results.push(true); }
    catch { results.push(false); }
  }
  return res.json({ synced: results.filter(Boolean).length, failed: results.filter(x => !x).length });
};
module.exports.config = { maxDuration: 60 };
