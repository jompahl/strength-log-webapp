const crypto = require('node:crypto');
const { getIntegration, setIntegration, deleteIntegration, serverClient } = require('./_supabase');

const WITHINGS_CLIENT_ID = process.env.WITHINGS_CLIENT_ID;
const WITHINGS_CLIENT_SECRET = process.env.WITHINGS_CLIENT_SECRET;
const WITHINGS_REDIRECT_URI = process.env.WITHINGS_REDIRECT_URI;
const WITHINGS_WEBHOOK_URI = process.env.WITHINGS_WEBHOOK_URI;
const WITHINGS_WEBHOOK_SECRET = process.env.WITHINGS_WEBHOOK_SECRET;
const TOKEN_SECRET = process.env.WITHINGS_TOKEN_ENCRYPTION_KEY;

function isConfigured() {
  return Boolean(process.env.SUPABASE_SECRET_KEY && WITHINGS_CLIENT_ID &&
    WITHINGS_CLIENT_SECRET && WITHINGS_REDIRECT_URI && TOKEN_SECRET);
}

function webhookUrl() {
  if (!WITHINGS_WEBHOOK_URI || !WITHINGS_WEBHOOK_SECRET) return '';
  const url = new URL(WITHINGS_WEBHOOK_URI);
  url.searchParams.set('token', WITHINGS_WEBHOOK_SECRET);
  return url.toString();
}

async function loadToken(sub) {
  const value = await getIntegration({ sub }, 'withings');
  return value ? JSON.parse(value.secret) : null;
}

async function saveToken(sub, token) {
  await setIntegration({ sub }, 'withings', JSON.stringify(token), { providerUserId: String(token.userId) });
}

async function deleteToken(sub) {
  await deleteIntegration({ sub }, 'withings');
}

async function loadTokenByWithingsUserId(userId) {
  const { data, error } = await serverClient().from('user_integrations').select('user_id')
    .eq('provider', 'withings').eq('meta->>providerUserId', String(userId)).maybeSingle();
  if (error) throw error;
  return data ? { sub: data.user_id, token: await loadToken(data.user_id) } : null;
}

function signState(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyState(value) {
  const [encoded, supplied] = String(value || '').split('.');
  if (!encoded || !supplied) return null;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest();
  const actual = Buffer.from(supplied, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return payload.exp > Date.now() ? payload : null;
  } catch (e) { return null; }
}

function cookieValue(req, name) {
  const cookies = String(req.headers.cookie || '').split(';');
  for (const part of cookies) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return '';
}

async function withingsRequest(url, params, accessToken = '') {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(10000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: new URLSearchParams(params),
  });
  const data = await response.json();
  if (!response.ok || Number(data.status) !== 0) {
    throw new Error(data.error || data.body?.error || `Withings API error ${data.status ?? response.status}`);
  }
  return data.body || {};
}

async function tokenRequest(params) {
  return withingsRequest('https://wbsapi.withings.net/v2/oauth2', {
    action: 'requesttoken', client_id: WITHINGS_CLIENT_ID, client_secret: WITHINGS_CLIENT_SECRET, ...params,
  });
}

function normalizeToken(data, previous = {}) {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous.refreshToken,
    expiresAt: Date.now() + Number(data.expires_in || 10800) * 1000,
    scope: data.scope || previous.scope || '',
    userId: data.userid || previous.userId,
    webhookSubscribed: Boolean(previous.webhookSubscribed),
    connectedAt: previous.connectedAt || new Date().toISOString(),
  };
}

async function usableToken(sub) {
  let token = await loadToken(sub);
  if (!token) return null;
  if (token.expiresAt > Date.now() + 60000) return token;
  if (!token.refreshToken) throw new Error('Withings authorization expired. Reconnect Withings.');
  const refreshed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refreshToken });
  token = normalizeToken(refreshed, token);
  await saveToken(sub, token);
  return token;
}

function dateInZone(timestamp, timeZone) {
  const date = new Date(Number(timestamp) * 1000);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch (e) { return date.toISOString().slice(0, 10); }
}

async function fetchWeights(accessToken, { startDate, endDate, lastUpdate } = {}) {
  const all = [];
  let offset = '';
  for (let page = 0; page < 20; page++) {
    const params = { action: 'getmeas', meastype: '1', category: '1' };
    if (lastUpdate) params.lastupdate = String(lastUpdate);
    else {
      if (startDate) params.startdate = String(startDate);
      if (endDate) params.enddate = String(endDate);
    }
    if (offset !== '') params.offset = String(offset);
    const body = await withingsRequest('https://wbsapi.withings.net/measure', params, accessToken);
    const timezone = body.timezone || 'UTC';
    for (const group of body.measuregrps || []) {
      const measure = (group.measures || []).find(item => Number(item.type) === 1);
      if (!measure) continue;
      const kg = Number(measure.value) * (10 ** Number(measure.unit || 0));
      if (!Number.isFinite(kg) || kg <= 0 || kg > 600) continue;
      all.push({
        date: dateInZone(group.date, timezone),
        kg: Math.round(kg * 1000) / 1000,
        source: 'withings',
        measuredAt: new Date(Number(group.date) * 1000).toISOString(),
        externalId: `withings:${group.grpid}`,
      });
    }
    if (!body.more) break;
    if (page === 19) throw new Error('Withings pagination limit exceeded.');
    offset = body.offset;
  }
  return all;
}

async function notificationRequest(action, accessToken) {
  const callbackurl = webhookUrl();
  if (!callbackurl) return false;
  await withingsRequest('https://wbsapi.withings.net/notify', {
    action, callbackurl, appli: '1', ...(action === 'subscribe' ? { comment: 'Strength Log automatic weight sync' } : {}),
  }, accessToken);
  return true;
}

function mergeWeightRows(existing, incoming) {
  const byDate = new Map((existing || []).map(row => [row.date, row]));
  const sorted = [...incoming].sort((a, b) => String(a.measuredAt).localeCompare(String(b.measuredAt)));
  sorted.forEach(row => byDate.set(row.date, row));
  return [...byDate.values()].filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date) && Number(row.kg) > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function updateProfileWeight(data) {
  const latest = (data.weights || [])[data.weights.length - 1];
  if (!latest || !data.profile) return;
  data.profile.weight_kg = latest.kg;
  if (data.profile.height_cm && data.profile.age) {
    const base = (10 * latest.kg) + (6.25 * data.profile.height_cm) - (5 * data.profile.age);
    data.profile.bmr = Math.round(base + (data.profile.sex === 'female' ? -161 : 5));
    data.profile.maintenance = Math.round(data.profile.bmr * Number(data.profile.activityMult || 1.2));
  }
}

async function mergeWeightsIntoCloud(sub, incoming) {
  if (!incoming.length) return { merged: 0 };
  const rows = new Map();
  for (const row of incoming.slice().sort((a,b) => a.measuredAt.localeCompare(b.measuredAt))) {
    rows.set(row.date, { user_id: sub, date: row.date, kg: row.kg, source: 'withings', measured_at: row.measuredAt, provider_id: row.externalId });
  }
  const { error } = await serverClient().from('weights').upsert([...rows.values()], { onConflict: 'user_id,date,source' });
  if (error) throw error;
  return { merged: rows.size };
}

function verifyWebhookSecret(value) {
  const supplied = Buffer.from(String(value || ''));
  const expected = Buffer.from(String(WITHINGS_WEBHOOK_SECRET || ''));
  return supplied.length === expected.length && supplied.length > 0 && crypto.timingSafeEqual(supplied, expected);
}

module.exports = {
  WITHINGS_CLIENT_ID, WITHINGS_REDIRECT_URI, cookieValue, deleteToken, fetchWeights, isConfigured,
  loadToken, loadTokenByWithingsUserId, mergeWeightsIntoCloud, normalizeToken, notificationRequest,
  saveToken, signState, tokenRequest, usableToken, verifyState, verifyWebhookSecret, webhookUrl,
};
