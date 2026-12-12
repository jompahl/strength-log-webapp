const crypto = require('node:crypto');
const { getIntegration, setIntegration, deleteIntegration, serverClient } = require('./_supabase');

const OURA_CLIENT_ID = process.env.OURA_CLIENT_ID;
const OURA_CLIENT_SECRET = process.env.OURA_CLIENT_SECRET;
const OURA_REDIRECT_URI = process.env.OURA_REDIRECT_URI;
const TOKEN_SECRET = process.env.OURA_TOKEN_ENCRYPTION_KEY;

function isConfigured() {
  return Boolean(process.env.SUPABASE_SECRET_KEY && OURA_CLIENT_ID && OURA_CLIENT_SECRET && OURA_REDIRECT_URI && TOKEN_SECRET);
}

async function loadToken(sub) {
  const value = await getIntegration({ sub }, 'oura');
  return value ? JSON.parse(value.secret) : null;
}

async function saveToken(sub, token) {
  await setIntegration({ sub }, 'oura', JSON.stringify(token), {});
}

async function deleteToken(sub) {
  await deleteIntegration({ sub }, 'oura');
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

async function tokenRequest(params) {
  const response = await fetch('https://api.ouraring.com/oauth/token', {
    signal: AbortSignal.timeout(10000),
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: OURA_CLIENT_ID, client_secret: OURA_CLIENT_SECRET }),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error(data.error_description || data.error || 'Oura token exchange failed');
  return data;
}

function normalizeToken(data, previous = {}) {
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || previous.refreshToken,
    expiresAt: Date.now() + Number(data.expires_in || 2592000) * 1000,
    scope: data.scope || previous.scope || '',
    connectedAt: previous.connectedAt || new Date().toISOString(),
  };
}

async function usableToken(sub) {
  let token = await loadToken(sub);
  if (!token) return null;
  if (token.expiresAt > Date.now() + 60000) return token;
  if (!token.refreshToken) throw new Error('Oura authorization expired. Reconnect Oura.');
  const refreshed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refreshToken });
  token = normalizeToken(refreshed, token);
  await saveToken(sub, token);
  return token;
}

async function fetchDailyActivity(accessToken, startDate, endDate) {
  const all = [];
  let nextToken = '';
  for (let page = 0; page < 10; page++) {
    const url = new URL('https://api.ouraring.com/v2/usercollection/daily_activity');
    url.searchParams.set('start_date', startDate);
    url.searchParams.set('end_date', endDate);
    if (nextToken) url.searchParams.set('next_token', nextToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || data.error || 'Could not load Oura activity data');
    all.push(...(data.data || []));
    nextToken = data.next_token || '';
    if (!nextToken) break;
    if (page === 9) throw new Error('Oura pagination limit exceeded.');
  }
  return all;
}

module.exports = {
  OURA_CLIENT_ID, OURA_REDIRECT_URI, cookieValue, deleteToken, fetchDailyActivity, isConfigured,
  loadToken, normalizeToken, saveToken, signState, tokenRequest, usableToken, verifyState,
};
