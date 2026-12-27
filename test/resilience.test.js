import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { AutomationError, MondayError } from '../src/http/errors.js';
import { createMondayClient } from '../src/monday/client.js';
import { runSetFirstSubitemStatus, runSetNextSubitemStatus } from '../src/services/actions.js';

const config = {
  signingSecret: 'main-secret',
  extraSigningSecrets: ['other-app-secret'],
  publicBaseUrl: 'https://automations.example.com',
  apiVersion: '2025-10',
  allowMissingAuth: false,
  allowInsecureJwt: false,
  logLevel: 'error',
  trustProxy: false,
  encryptionKey: randomBytes(32),
  oauth: { redirectUri: 'https://automations.example.com/oauth/callback' },
};

async function withServer(options, fn) {
  const server = createApp({ config, ...options }).listen(0);
  await once(server, 'listening');
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const post = (url, body, secret) => fetch(url, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    ...(secret ? { Authorization: jwt.sign({ accountId: 1, shortLivedToken: 'slt' }, secret) } : {}),
  },
  body,
});

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('malformed and oversized bodies are client errors, not 500', async () => {
  await withServer({ monday: {} }, async (base) => {
    assert.equal((await post(`${base}/actions/set-first-subitem-status`, '{bad')).status, 400);
    const big = JSON.stringify({ x: 'a'.repeat(1_100_000) });
    assert.equal((await post(`${base}/actions/set-first-subitem-status`, big)).status, 413);
  });
});

test('field options return an empty list when monday fails, but still reject bad signatures', async () => {
  const monday = { query: async () => { throw new MondayError('down', { transient: true }); } };
  await withServer({ monday }, async (base) => {
    const failed = await post(`${base}/fields/boards`, '{}', 'main-secret');
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), []);
    assert.equal((await post(`${base}/fields/boards`, '{}', 'unknown-secret')).status, 401);
  });
});

test('requests signed by an additional configured app are accepted', async () => {
  const monday = { query: async () => ({ boards: [{ id: 5, name: 'Board' }] }) };
  await withServer({ monday }, async (base) => {
    const response = await post(`${base}/fields/boards`, '{}', 'other-app-secret');
    assert.deepEqual(await response.json(), [{ title: 'Board', value: '5' }]);
  });
  assert.deepEqual(loadConfig({ MONDAY_EXTRA_SIGNING_SECRETS: ' a, b ,' }).extraSigningSecrets, ['a', 'b']);
  assert.deepEqual(loadConfig({}).extraSigningSecrets, []);
});

test('OAuth callback answers when the cookie is malformed', async () => {
  await withServer({ monday: {}, tokens: {}, authClient: {} }, async (base) => {
    const response = await fetch(`${base}/oauth/callback?code=a&state=b`, {
      headers: { cookie: 'sa_oauth_nonce=%zz' },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 400);
  });
});

test('monday client retries transient failures and not permanent ones', async () => {
  let calls = 0;
  const flaky = createMondayClient(config, {
    baseDelayMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return calls === 2 ? reply(429, {}) : reply(200, { data: { ok: 1 } });
    },
  });
  assert.deepEqual(await flaky.query('t', 'query { me { id } }'), { ok: 1 });
  assert.equal(calls, 3);

  calls = 0;
  const denied = createMondayClient(config, { baseDelayMs: 1, fetchImpl: async () => { calls += 1; return reply(401, {}); } });
  await assert.rejects(() => denied.query('t', 'query { me { id } }'), (error) => error.status === 401);
  assert.equal(calls, 1);

  calls = 0;
  const down = createMondayClient(config, { baseDelayMs: 1, fetchImpl: async () => { calls += 1; return reply(503, {}); } });
  await assert.rejects(() => down.query('t', 'query { me { id } }'), (error) => error.transient);
  assert.equal(calls, 3);
});

test('an unconfirmed write is not offered for retry when the changed subitem was inferred', async () => {
  const subitem = (id, updated) => ({ id, name: `S${id}`, updated_at: updated, board: { id: '99' }, column_values: [] });
  const monday = {
    async query(token, query) {
      if (query.includes('change_multiple_column_values')) throw new MondayError('timeout', { transient: true });
      return {
        items: [{
          id: '10', name: 'P', board: { id: '1' }, parent_item: null, column_values: [],
          subitems: [subitem('21', '2026-01-01T00:00:02Z'), subitem('22', '2026-01-01T00:00:01Z'), subitem('23', '2026-01-01T00:00:00Z')],
        }],
      };
    },
  };
  const input = { columnId: 'status', status: { id: 1, label: 'Done' } };
  await assert.rejects(() => runSetNextSubitemStatus(monday, 't', { ...input, itemId: '10' }),
    (error) => error instanceof AutomationError && error.httpStatus === 400);
  // With an explicit subitem a retry always hits the same target, so it stays retryable.
  await assert.rejects(() => runSetNextSubitemStatus(monday, 't', { ...input, parentItemId: '10', currentSubitemId: '21' }),
    (error) => error instanceof MondayError && error.transient);
});

test('a label sent only as an id is written once, and skipped when already set', async () => {
  const writes = [];
  let current = 1;
  const monday = {
    async query(token, query, variables) {
      if (query.includes('change_multiple_column_values')) {
        writes.push(JSON.parse(variables.columnValues));
        return {};
      }
      return {
        items: [{
          id: '10', name: 'P', board: { id: '1' }, parent_item: null, column_values: [],
          subitems: [{ id: '21', name: 'S', updated_at: null, board: { id: '99' }, column_values: [{ id: 'status', text: 'x', type: 'status', index: current }] }],
        }],
      };
    },
  };
  const input = { itemId: '10', columnId: 'status', status: { id: 0, label: null } }; // label id 0 is valid
  assert.equal((await runSetFirstSubitemStatus(monday, 't', input)).skipped, false);
  assert.deepEqual(writes, [{ status: { index: 0 } }]);
  current = 0;
  assert.equal((await runSetFirstSubitemStatus(monday, 't', input)).skipped, true);
  current = null; // blank status is not label 0
  assert.equal((await runSetFirstSubitemStatus(monday, 't', input)).skipped, false);
  assert.equal(writes.length, 2);
});
