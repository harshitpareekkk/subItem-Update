import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { createPkcePair, deriveKey, seal, unseal } from '../src/lib/crypto.js';
import { createMondayAuthClient, OAuthError } from '../src/oauth/mondayAuth.js';
import { createTokenService, TokenUnavailableError } from '../src/oauth/tokens.js';
import { createMemoryTokenStore } from '../src/store/tokenStore.js';
import { createMondayTokenStore, INDEX_KEY } from '../src/store/mondayTokenStore.js';
import { loadMondayCodeEnvironment } from '../src/runtimeEnv.js';

const encryptionKey = randomBytes(32);
const config = {
  appId: '100',
  signingSecret: 'signing-secret',
  publicBaseUrl: 'https://automations.example.com',
  apiVersion: '2025-10',
  allowMissingAuth: false,
  allowInsecureJwt: false,
  apiToken: 'personal-token',
  logPayloads: false,
  logLevel: 'warn',
  trustProxy: false,
  adminApiKey: 'admin-key-that-is-long-enough-123',
  encryptionKey,
  oauth: {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://automations.example.com/oauth/callback',
    scopes: 'boards:read boards:write',
    appVersionId: '18513944',
    authBaseUrl: 'https://auth.monday.test',
    successRedirect: '',
    forceInstall: true,
    refreshSkewMs: 5 * 60 * 1000,
  },
};

// A monday-style JWT (unsigned for tests; the app only reads claims from tokens monday issued).
function fakeJwt(claims) {
  return jwt.sign(claims, 'not-checked');
}

function accessToken({ accountId = '777', userId = '42', expiresInSec = 3600, n = 1 } = {}) {
  return fakeJwt({ actid: Number(accountId), uid: Number(userId), n, exp: Math.floor(Date.now() / 1000) + expiresInSec });
}

function fakeAuthServer({ failRefreshWith = null } = {}) {
  const calls = [];
  const usedRefresh = new Set();
  let counter = 0;
  const pair = (expiresInSec = 3600) => {
    counter += 1;
    return {
      access_token: accessToken({ expiresInSec, n: counter }),
      refresh_token: fakeJwt({ kind: 'refresh', n: counter, exp: Math.floor(Date.now() / 1000) + 30 * 86400 }),
      token_type: 'Bearer',
      scope: 'boards:read boards:write',
    };
  };
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.endsWith('/oauth_ms/oauth/token')) {
      if (body.client_id !== 'client-id' || body.client_secret !== 'client-secret') return reply(401, { error: 'invalid_client' });
      if (body.grant_type === 'authorization_code') {
        if (body.code !== 'good-code') return reply(400, { error: 'invalid_grant', error_description: 'bad code' });
        return reply(200, pair());
      }
      if (body.grant_type === 'refresh_token') {
        if (failRefreshWith) return reply(failRefreshWith.status, { error: failRefreshWith.error });
        if (usedRefresh.has(body.refresh_token)) return reply(400, { error: 'invalid_grant' });
        usedRefresh.add(body.refresh_token);
        return reply(200, pair());
      }
    }
    if (url.endsWith('/oauth_ms/oauth/revoke')) return reply(200, {});
    if (url.endsWith('/oauth_ms/oauth/migrate')) return reply(200, { ...pair(), already_migrated: false });
    return reply(404, { error: 'not_found' });
  };
  return { calls, fetchImpl, pair };
}

function services({ auth = fakeAuthServer(), now } = {}) {
  const authClient = createMondayAuthClient(config, { fetchImpl: auth.fetchImpl });
  const tokenStore = createMemoryTokenStore();
  const tokens = createTokenService({ config, store: tokenStore, authClient, monday: null, now });
  return { auth, authClient, tokenStore, tokens };
}

test('PKCE pair uses S256 and a 43-character verifier', () => {
  const { codeVerifier, codeChallenge } = createPkcePair();
  assert.equal(codeVerifier.length, 43);
  assert.equal(codeChallenge, createHash('sha256').update(codeVerifier).digest('base64url'));
});

test('sealed values round-trip and reject tampering and the wrong key', () => {
  const key = deriveKey(encryptionKey, 'a');
  const sealed = seal(key, 'secret value');
  assert.equal(unseal(key, sealed), 'secret value');
  const parts = sealed.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => unseal(key, parts.join('.')));
  assert.throws(() => unseal(deriveKey(encryptionKey, 'b'), sealed));
});

test('authorize URL carries PKCE, state, redirect, scopes and app version', () => {
  const { authClient } = services();
  const url = new URL(authClient.authorizeUrl({ state: 'st', codeChallenge: 'ch' }));
  assert.equal(url.origin + url.pathname, 'https://auth.monday.test/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(url.searchParams.get('redirect_uri'), config.oauth.redirectUri);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'ch');
  assert.equal(url.searchParams.get('state'), 'st');
  assert.equal(url.searchParams.get('scope'), 'boards:read boards:write');
  assert.equal(url.searchParams.get('app_version_id'), '18513944');
  assert.equal(url.searchParams.get('force_install_if_needed'), 'true');
});

test('connecting stores tokens per account and reads expiry from the JWT', async () => {
  const { auth, tokens, tokenStore } = services();
  const connected = await tokens.connectFromGrant(auth.pair());
  assert.equal(connected.accountId, '777');
  assert.equal(connected.userId, '42');
  const record = await tokenStore.get('777');
  assert.ok(record.accessExpiresAt > Date.now() + 50 * 60 * 1000);
  assert.ok(record.refreshExpiresAt > Date.now() + 29 * 86400 * 1000);
  const status = await tokens.status('777');
  assert.equal(status.connected, true);
});

test('a fresh token is returned without refreshing', async () => {
  const { auth, tokens } = services();
  const grant = auth.pair();
  await tokens.connectFromGrant(grant);
  assert.equal(await tokens.getAccessToken('777'), grant.access_token);
  assert.equal(auth.calls.filter((call) => call.body.grant_type === 'refresh_token').length, 0);
});

test('a token within 5 minutes of expiry is refreshed and the rotated refresh token is persisted', async () => {
  const { auth, tokens, tokenStore } = services();
  const grant = auth.pair(120); // expires in 2 minutes
  await tokens.connectFromGrant(grant);
  const token = await tokens.getAccessToken('777');
  assert.notEqual(token, grant.access_token);
  const record = await tokenStore.get('777');
  assert.notEqual(record.refreshToken, grant.refresh_token);
  assert.equal(record.accessToken, token);
  assert.ok(record.refreshedAt);
});

test('concurrent requests share one refresh (single-use refresh tokens are never reused)', async () => {
  const { auth, tokens } = services();
  await tokens.connectFromGrant(auth.pair(60));
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => tokens.getAccessToken('777')));
  assert.equal(new Set(results).size, 1);
  assert.equal(auth.calls.filter((call) => call.body.grant_type === 'refresh_token').length, 1);
});

test('invalid_grant on refresh marks the account for re-authorization and stops retrying', async () => {
  const { auth, tokens, tokenStore } = services({ auth: fakeAuthServer({ failRefreshWith: { status: 400, error: 'invalid_grant' } }) });
  await tokens.connectFromGrant(auth.pair(60));
  await assert.rejects(() => tokens.getAccessToken('777'), (error) => error instanceof TokenUnavailableError && error.code === 'reauth_required');
  const record = await tokenStore.get('777');
  assert.equal(record.status, 'reauth_required');
  assert.equal(record.refreshToken, null);
  await assert.rejects(() => tokens.getAccessToken('777'), (error) => error.code === 'reauth_required');
  assert.equal(auth.calls.filter((call) => call.body.grant_type === 'refresh_token').length, 1);
});

test('a transient refresh failure keeps using the still-valid token', async () => {
  const { auth, tokens } = services({ auth: fakeAuthServer({ failRefreshWith: { status: 503, error: 'unavailable' } }) });
  const grant = auth.pair(120);
  await tokens.connectFromGrant(grant);
  assert.equal(await tokens.getAccessToken('777'), grant.access_token);
});

test('a 401 from monday triggers one refresh and one retry', async () => {
  const { auth, tokens } = services();
  const grant = auth.pair();
  await tokens.connectFromGrant(grant);
  const seen = [];
  const result = await tokens.withAccountToken('777', async (token) => {
    seen.push(token);
    if (seen.length === 1) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
});

test('unknown accounts are reported as not connected', async () => {
  const { tokens } = services();
  await assert.rejects(() => tokens.getAccessToken('999'), (error) => error.code === 'not_connected');
});

test('revoking calls monday for both tokens and removes the record', async () => {
  const { auth, tokens, tokenStore } = services();
  await tokens.connectFromGrant(auth.pair());
  const result = await tokens.revokeAccount('777');
  assert.deepEqual(result.tokens.sort(), ['access_token', 'refresh_token']);
  assert.equal(await tokenStore.get('777'), null);
  const revokes = auth.calls.filter((call) => call.url.endsWith('/revoke'));
  assert.equal(revokes.length, 2);
  assert.equal(revokes[0].body.client_secret, 'client-secret');
});

test('legacy app tokens migrate to an OAuth 2.1 pair', async () => {
  const { tokens } = services();
  const result = await tokens.migrateLegacyToken('legacy-app-token');
  assert.equal(result.accountId, '777');
  assert.equal(result.alreadyMigrated, false);
});

test('auth server errors keep the monday error code', async () => {
  const { authClient } = services();
  await assert.rejects(() => authClient.exchangeCode({ code: 'bad', codeVerifier: 'v' }),
    (error) => error instanceof OAuthError && error.code === 'invalid_grant' && error.status === 400);
});

function fakeSecureStorage({ failFirstWrites = 0 } = {}) {
  const data = new Map();
  let failures = failFirstWrites;
  return {
    data,
    async get(key) {
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    async set(key, value) {
      if (failures > 0) {
        failures -= 1;
        throw new Error('429 rate limited');
      }
      data.set(key, structuredClone(value));
      return true;
    },
    async delete(key) {
      data.delete(key);
      return true;
    },
  };
}

test('monday SecureStorage store: one key per tenant, sealed tokens, index for listing', async () => {
  const secureStorage = fakeSecureStorage();
  const key = deriveKey(encryptionKey, 'token-store');
  const store = createMondayTokenStore(key, { secureStorage });
  await store.save({ accountId: '777', userId: '42', accessToken: 'plain-access', refreshToken: 'plain-refresh', status: 'active' });
  await store.save({ accountId: '888', userId: '43', accessToken: 'a2', refreshToken: 'r2', status: 'active' });
  await store.save({ accountId: '777', userId: '42', accessToken: 'plain-access-2', refreshToken: 'plain-refresh-2', status: 'active' });

  assert.deepEqual([...secureStorage.data.keys()].sort(), [INDEX_KEY, 'tenant:777', 'tenant:888'].sort());
  const raw = JSON.stringify(secureStorage.data.get('tenant:777'));
  assert.equal(raw.includes('plain-access'), false);
  assert.equal(raw.includes('plain-refresh'), false);
  assert.deepEqual(secureStorage.data.get(INDEX_KEY).accountIds, ['777', '888']);

  const record = await store.get('777');
  assert.equal(record.accessToken, 'plain-access-2');
  assert.equal(record.refreshToken, 'plain-refresh-2');

  const listed = await store.list();
  assert.deepEqual(listed.map((entry) => entry.accountId), ['777', '888']);
  assert.equal(listed[0].accessToken, undefined);
  assert.equal(listed[0].hasAccessToken, true);

  await store.delete('777');
  assert.equal(await store.get('777'), null);
  assert.deepEqual(secureStorage.data.get(INDEX_KEY).accountIds, ['888']);
  assert.equal(await store.get('999'), null);
});

test('monday SecureStorage store retries rate-limited writes', async () => {
  const secureStorage = fakeSecureStorage({ failFirstWrites: 2 });
  const store = createMondayTokenStore(deriveKey(encryptionKey, 'token-store'), { secureStorage, retry: { baseDelayMs: 5 } });
  await store.save({ accountId: '777', accessToken: 'a', refreshToken: 'r', status: 'active' });
  assert.equal((await store.get('777')).accessToken, 'a');
});

test('token service runs end to end on the monday SecureStorage store', async () => {
  const auth = fakeAuthServer();
  const authClient = createMondayAuthClient(config, { fetchImpl: auth.fetchImpl });
  const store = createMondayTokenStore(deriveKey(encryptionKey, 'token-store'), { secureStorage: fakeSecureStorage() });
  const tokens = createTokenService({ config, store, authClient, monday: null });
  await tokens.connectFromGrant(auth.pair(60));
  const fresh = await tokens.getAccessToken('777');
  assert.ok(fresh);
  assert.equal(auth.calls.filter((call) => call.body.grant_type === 'refresh_token').length, 1);
  assert.equal((await tokens.status('777')).connected, true);
  await tokens.revokeAccount('777');
  assert.equal((await tokens.status('777')).connected, false);
});

test('monday code environment loader is a no-op locally', () => {
  const env = { FOO: 'bar' };
  assert.deepEqual(loadMondayCodeEnvironment(env), { source: 'local' });
  assert.deepEqual(env, { FOO: 'bar' });
});
test('config validation blocks unsafe production settings', () => {
  const production = loadConfig({
    NODE_ENV: 'production',
    PUBLIC_BASE_URL: 'http://insecure.example.com',
    ALLOW_MISSING_AUTH: 'true',
    MONDAY_CLIENT_ID: 'id',
  });
  const { errors } = validateConfig(production);
  assert.ok(errors.some((message) => message.includes('https')));
  assert.ok(errors.some((message) => message.includes('ALLOW_MISSING_AUTH')));
  assert.ok(errors.some((message) => message.includes('MONDAY_CLIENT_SECRET')));
  assert.ok(errors.some((message) => message.includes('TOKEN_ENCRYPTION_KEY')));
  assert.throws(() => loadConfig({ TOKEN_ENCRYPTION_KEY: 'too-short' }));
});

async function startApp({ auth = fakeAuthServer(), monday = null } = {}) {
  const { authClient, tokens, tokenStore } = services({ auth });
  const app = createApp({ config, monday: monday || { query: async () => ({}) }, tokens, authClient });
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, server, tokens, tokenStore, auth };
}

test('OAuth start -> monday -> callback connects the account', async () => {
  const ctx = await startApp();
  try {
    const start = await fetch(`${ctx.base}/oauth/start`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get('location'));
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256');
    const cookie = start.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /Secure/i);
    assert.match(cookie, /SameSite=Lax/i);
    const state = location.searchParams.get('state');
    const challenge = location.searchParams.get('code_challenge');

    const callback = await fetch(`${ctx.base}/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`, {
      headers: { cookie: cookie.split(';')[0] },
    });
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /Connected/);

    const exchange = ctx.auth.calls.find((call) => call.body.grant_type === 'authorization_code');
    assert.equal(exchange.body.redirect_uri, config.oauth.redirectUri);
    assert.equal(createHash('sha256').update(exchange.body.code_verifier).digest('base64url'), challenge);
    assert.equal((await ctx.tokens.status('777')).connected, true);
  } finally {
    ctx.server.close();
  }
});

test('OAuth callback rejects a missing cookie, a forged state, and a denied consent', async () => {
  const ctx = await startApp();
  try {
    const start = await fetch(`${ctx.base}/oauth/start`, { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');

    const noCookie = await fetch(`${ctx.base}/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`);
    assert.equal(noCookie.status, 400);

    const forged = await fetch(`${ctx.base}/oauth/callback?code=good-code&state=forged`, {
      headers: { cookie: start.headers.get('set-cookie').split(';')[0] },
    });
    assert.equal(forged.status, 400);

    const denied = await fetch(`${ctx.base}/oauth/callback?error=access_denied&state=x`);
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /access_denied/);
    assert.equal(ctx.auth.calls.filter((call) => call.body.grant_type === 'authorization_code').length, 0);
  } finally {
    ctx.server.close();
  }
});

test('actions fall back to the stored OAuth token when monday sends no short-lived token', async () => {
  const seenTokens = [];
  const monday = {
    async query(token, query) {
      seenTokens.push(token);
      if (query.includes('change_multiple_column_values')) return { change_multiple_column_values: { id: '21' } };
      return {
        items: [{
          id: '10', name: 'Parent', board: { id: '1' }, parent_item: null,
          subitems: [{ id: '21', name: 'First', updated_at: null, board: { id: '99' }, column_values: [{ id: 'status', text: '', type: 'status' }] }],
          column_values: [],
        }],
      };
    },
  };
  const ctx = await startApp({ monday });
  try {
    const grant = ctx.auth.pair();
    await ctx.tokens.connectFromGrant(grant);
    const requestJwt = jwt.sign({ accountId: 777, userId: 42 }, config.signingSecret); // no shortLivedToken
    const response = await fetch(`${ctx.base}/actions/set-first-subitem-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: requestJwt },
      body: JSON.stringify({ payload: { inputFields: { itemId: '10', columnId: 'status', statusValue: JSON.stringify({ id: 1, label: 'Done' }) } } }),
    });
    assert.equal(response.status, 200);
    assert.ok(seenTokens.length > 0);
    assert.ok(seenTokens.every((token) => token === grant.access_token));
  } finally {
    ctx.server.close();
  }
});

test('requests without a short-lived token never fall back to the personal API token', async () => {
  const ctx = await startApp();
  try {
    const requestJwt = jwt.sign({ accountId: 555, userId: 1 }, config.signingSecret); // account not connected
    const response = await fetch(`${ctx.base}/fields/boards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: requestJwt },
      body: '{}',
    });
    assert.equal(response.status, 401);
  } finally {
    ctx.server.close();
  }
});

test('uninstall webhook verifies the client-secret signature, then revokes and deletes only that tenant', async () => {
  const ctx = await startApp();
  try {
    await ctx.tokens.connectFromGrant(ctx.auth.pair());
    await ctx.tokenStore.save({ accountId: '888', accessToken: 'other', refreshToken: 'other-r', status: 'active' });

    const body = JSON.stringify({ type: 'uninstall', data: { app_id: 100, account_id: 777 } });
    const forged = await fetch(`${ctx.base}/lifecycle/monday`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: jwt.sign({}, 'wrong-secret') },
      body,
    });
    assert.equal(forged.status, 401);
    assert.ok(await ctx.tokenStore.get('777'));

    const response = await fetch(`${ctx.base}/lifecycle/monday`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: jwt.sign({ accountId: 777 }, config.oauth.clientSecret) },
      body,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).tokensRevoked, true);
    assert.equal(await ctx.tokenStore.get('777'), null);
    assert.ok(await ctx.tokenStore.get('888')); // other tenant untouched
    assert.equal(ctx.auth.calls.filter((call) => call.url.endsWith('/revoke')).length, 2);

    const install = await fetch(`${ctx.base}/lifecycle/monday`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: jwt.sign({}, config.oauth.clientSecret) },
      body: JSON.stringify({ type: 'install', data: { account_id: 999 } }),
    });
    assert.equal(install.status, 200);
  } finally {
    ctx.server.close();
  }
});

test('OAuth start is rate limited per client', async () => {
  const ctx = await startApp();
  try {
    let last;
    for (let i = 0; i < 31; i += 1) last = await fetch(`${ctx.base}/oauth/start`, { redirect: 'manual' });
    assert.equal(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
  } finally {
    ctx.server.close();
  }
});

test('admin endpoints need the admin key and never return token values', async () => {
  const ctx = await startApp();
  try {
    await ctx.tokens.connectFromGrant(ctx.auth.pair());
    const denied = await fetch(`${ctx.base}/admin/oauth/accounts`);
    assert.equal(denied.status, 401);
    const response = await fetch(`${ctx.base}/admin/oauth/accounts`, { headers: { 'x-admin-key': config.adminApiKey } });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes('eyJ'), false);
    assert.equal(JSON.parse(text).accounts[0].accountId, '777');
    const health = await (await fetch(`${ctx.base}/health`)).json();
    assert.equal(health.oauth, true);
  } finally {
    ctx.server.close();
  }
});
