import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { deriveKey } from '../src/lib/crypto.js';
import { createMondayAuthClient } from '../src/oauth/mondayAuth.js';
import { createTokenService } from '../src/oauth/tokens.js';
import { createMondayTokenStore } from '../src/store/mondayTokenStore.js';

const config = {
  signingSecret: 'signing-secret',
  publicBaseUrl: 'https://app.example.com',
  logLevel: 'error',
  trustProxy: false,
  adminApiKey: 'admin-key-that-is-long-enough-123',
  encryptionKey: randomBytes(32),
  oauth: {
    clientId: 'id', clientSecret: 'client-secret', redirectUri: 'https://app.example.com/oauth/callback',
    authBaseUrl: 'https://auth.monday.test', forceInstall: true, refreshSkewMs: 300_000,
  },
};
const inOneHour = () => Math.floor(Date.now() / 1000) + 3600;

// Runs the real app, token service and SecureStorage store; only monday itself is faked.
async function withApp(fn) {
  const data = new Map();
  const secureStorage = {
    get: async (key) => structuredClone(data.get(key) ?? null),
    set: async (key, value) => { data.set(key, structuredClone(value)); return true; },
    delete: async (key) => data.delete(key),
  };
  // The authorization code names the account that is authorizing.
  const fetchImpl = async (url, init) => {
    const { code } = JSON.parse(init.body);
    const body = {
      access_token: jwt.sign({ actid: Number(code), uid: 42, exp: inOneHour() }, 'x'),
      refresh_token: jwt.sign({ r: code, exp: inOneHour() }, 'x'),
      scope: 'boards:read boards:write',
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const authClient = createMondayAuthClient(config, { fetchImpl });
  const store = createMondayTokenStore(deriveKey(config.encryptionKey, 'token-store'), { secureStorage });
  const tokens = createTokenService({ config, store, authClient, monday: null });
  const server = createApp({ config, monday: {}, tokens, authClient }).listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const admin = async (path = '') => (await fetch(`${base}/admin/oauth/accounts${path}`, { headers: { 'x-admin-key': config.adminApiKey } })).json();
  const webhook = (type, accountId) => fetch(`${base}/lifecycle/monday`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: jwt.sign({}, config.oauth.clientSecret) },
    body: JSON.stringify({
      type,
      data: { account_id: accountId, account_name: `Tenant ${accountId}`, account_slug: `t${accountId}`, account_tier: 'pro', user_id: 42, user_email: 'person@example.com', user_name: 'Some Person' },
    }),
  });
  const authorize = async (accountId) => {
    const start = await fetch(`${base}/oauth/start`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location'));
    assert.equal(location.searchParams.get('force_install_if_needed'), 'true');
    return fetch(`${base}/oauth/callback?code=${accountId}&state=${encodeURIComponent(location.searchParams.get('state'))}`, {
      headers: { cookie: start.headers.get('set-cookie').split(';')[0] },
    });
  };
  try {
    await fn({ data, tokens, admin, webhook, authorize });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('an install without OAuth is listed as pending, then becomes active after authorization', async () => {
  await withApp(async ({ data, tokens, admin, webhook, authorize }) => {
    assert.equal((await (await webhook('install', 501)).json()).status, 'pending_authorization');
    const pending = await admin('/501');
    assert.equal(pending.connected, false);
    assert.equal(pending.accountName, 'Tenant 501');
    assert.equal(pending.connectUrl, 'https://app.example.com/oauth/start');
    await assert.rejects(() => tokens.getAccessToken('501'), (error) => error.code === 'not_connected');
    assert.equal((await admin('/501')).status, 'pending_authorization');
    assert.equal(JSON.stringify([...data]).includes('person@example.com'), false);

    assert.equal((await authorize(501)).status, 200);
    const active = await admin('/501');
    assert.equal(active.status, 'active');
    assert.equal(active.accountName, 'Tenant 501');
    assert.equal(active.hasRefreshToken, true);
    assert.equal(active.connectUrl, null);
  });
});

test('an install webhook that arrives after OAuth keeps the tokens', async () => {
  await withApp(async ({ tokens, admin, webhook, authorize }) => {
    await authorize(502);
    const token = await tokens.getAccessToken('502');
    assert.equal((await (await webhook('install', 502)).json()).status, 'active');
    assert.equal(await tokens.getAccessToken('502'), token);
    assert.equal((await admin('/502')).accountSlug, 't502');
  });
});

test('several tenants are stored separately; uninstall removes only one; tokens are never exposed', async () => {
  await withApp(async ({ data, admin, webhook, authorize }) => {
    await Promise.all([authorize(601), authorize(602), webhook('install', 603)]);
    const listed = await admin();
    assert.deepEqual(listed.accounts.map((entry) => entry.accountId).sort(), ['601', '602', '603']);
    assert.equal(JSON.stringify(listed).includes('eyJ'), false);
    assert.equal(JSON.stringify([...data]).includes('eyJ'), false); // sealed at rest
    await webhook('uninstall', 601);
    assert.deepEqual((await admin()).accounts.map((entry) => entry.accountId).sort(), ['602', '603']);
  });
});
