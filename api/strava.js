const { randomBytes, createHmac } = require('node:crypto');
const { verifyUser, getIntegration, setIntegration, deleteIntegration, serverClient } = require('./_supabase');
const { toCardioActivity } = require('./_strava-activity');

const { STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, STRAVA_REDIRECT_URI, STRAVA_WEBHOOK_TOKEN } = process.env;
const configured = Boolean(STRAVA_CLIENT_ID && STRAVA_CLIENT_SECRET && STRAVA_REDIRECT_URI &&
  STRAVA_WEBHOOK_TOKEN && process.env.SUPABASE_SECRET_KEY);
const cookie = 'strava_oauth';
const api = 'https://www.strava.com/api/v3';

function sign(value) {
  return createHmac('sha256', STRAVA_CLIENT_SECRET).update(value).digest('base64url');
}

async function exchange(params) {
  const response = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: STRAVA_CLIENT_ID, client_secret: STRAVA_CLIENT_SECRET, ...params }),
  });
  if (!response.ok) throw new Error('Strava authorization failed. Reconnect and try again.');
  return response.json();
}

async function saveToken(user, token, athleteId) {
  if (!Number.isSafeInteger(Number(athleteId)) || Number(athleteId) <= 0 ||
      !token.access_token || !token.refresh_token || !Number.isFinite(token.expires_at)) {
    throw new Error('Strava returned incomplete authorization details.');
  }
  const { access_token, refresh_token, expires_at } = token;
  const credentials = { access_token, refresh_token, expires_at };
  await setIntegration(user, 'strava', JSON.stringify(credentials), { athleteId: String(athleteId) });
  return credentials;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {};
  if (!configured) {
    if (req.method === 'POST' && !q.webhook) return res.status(200).json({ ok: true, configured: false });
    return res.status(503).end();
  }
  try {
    if (q.webhook) {
      if (q.webhook !== STRAVA_WEBHOOK_TOKEN) return res.status(404).end();
      if (req.method === 'GET' && q['hub.mode'] === 'subscribe' &&
          q['hub.verify_token'] === STRAVA_WEBHOOK_TOKEN && typeof q['hub.challenge'] === 'string') {
        return res.status(200).json({ 'hub.challenge': q['hub.challenge'] });
      }
      if (req.method !== 'POST') return res.status(405).end();
      const event = req.body;
      if (event?.object_type === 'athlete' && event.updates?.authorized === 'false' &&
          Number.isSafeInteger(event.owner_id)) {
        const { data, error } = await serverClient().from('user_integrations').select('user_id')
          .eq('provider', 'strava').eq('meta->>athleteId', String(event.owner_id));
        if (error) throw new Error('Strava disconnect could not be processed.');
        await Promise.all(data.map(row => deleteIntegration({ sub: row.user_id }, 'strava')));
      }
      return res.status(200).end();
    }
    if (req.method === 'GET') {
      const origin = new URL(STRAVA_REDIRECT_URI).origin;
      const finish = (status) => {
        res.setHeader('Location', `${origin}/?strava=${status}`);
        return res.status(302).end();
      };
      const stored = req.headers.cookie?.split('; ').find(value => value.startsWith(`${cookie}=`))?.slice(cookie.length + 1);
      res.setHeader('Set-Cookie', `${cookie}=; HttpOnly; Secure; SameSite=Lax; Path=/api/strava; Max-Age=0`);
      try {
        const [payload, signature] = (stored || '').split('.');
        if (!payload || sign(payload) !== signature) return finish('error');
        const state = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (state.exp < Date.now() || state.nonce !== q.state || !q.code ||
            !String(q.scope || '').split(',').includes('activity:read')) return finish('error');
        const token = await exchange({ grant_type: 'authorization_code', code: q.code });
        await saveToken({ sub: state.sub }, token, token.athlete?.id);
        return finish('connected');
      } catch {
        return finish('error');
      }
    }
    if (req.method !== 'POST') return res.status(405).end();
    const user = await verifyUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again.' });
    const action = req.body?.action;
    if (action === 'connect') {
      const nonce = randomBytes(24).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ sub: user.sub, nonce, exp: Date.now() + 600000 })).toString('base64url');
      res.setHeader('Set-Cookie', `${cookie}=${payload}.${sign(payload)}; HttpOnly; Secure; SameSite=Lax; Path=/api/strava; Max-Age=600`);
      const url = new URL('https://www.strava.com/oauth/authorize');
      url.search = new URLSearchParams({ client_id: STRAVA_CLIENT_ID, redirect_uri: STRAVA_REDIRECT_URI,
        response_type: 'code', scope: 'activity:read', state: nonce });
      return res.json({ ok: true, url: url.href });
    }
    const integration = await getIntegration(user, 'strava');
    if (action === 'status') return res.json({ ok: true, configured: true, connected: Boolean(integration) });
    if (!integration) return res.status(409).json({ error: 'Connect Strava first.' });
    if (action === 'disconnect') {
      let token = JSON.parse(integration.secret);
      if (token.expires_at <= Date.now() / 1000 + 60) {
        token = await saveToken(user, await exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token }), integration.meta.athleteId);
      }
      const revoked = await fetch('https://www.strava.com/oauth/deauthorize', {
        method: 'POST', headers: { Authorization: `Bearer ${token.access_token}` },
      });
      if (!revoked.ok && revoked.status !== 401) {
        return res.status(502).json({ error: 'Could not revoke access. Disconnect AthleteOS in Strava settings or try again.' });
      }
      await deleteIntegration(user, 'strava');
      return res.json({ ok: true });
    }
    if (action !== 'sync') return res.status(400).json({ error: 'Unknown Strava action.' });
    let token = JSON.parse(integration.secret);
    if (token.expires_at <= Date.now() / 1000 + 60) {
      token = await saveToken(user, await exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token }), integration.meta.athleteId);
    }
    const response = await fetch(`${api}/athlete/activities?per_page=100`, { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (response.status === 401) {
      await deleteIntegration(user, 'strava');
      return res.status(401).json({ error: 'Strava access expired. Reconnect to continue.' });
    }
    if (!response.ok) throw new Error('Strava is unavailable. Try again later.');
    const rows = await response.json();
    return res.json({ ok: true, activities: rows.map(toCardioActivity).filter(Boolean) });
  } catch {
    return res.status(502).json({ error: 'Strava could not complete this request. Try again later.' });
  }
};
