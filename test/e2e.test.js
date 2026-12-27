// End-to-end: signed HTTP requests -> real app, client, services and store -> a stateful fake of monday's API.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { deriveKey, seal } from '../src/lib/crypto.js';
import { createMondayClient } from '../src/monday/client.js';
import { createMondayAuthClient } from '../src/oauth/mondayAuth.js';
import { createTokenService } from '../src/oauth/tokens.js';
import { resetChangeClaims } from '../src/services/changedSubitem.js';
import { createMemoryTokenStore } from '../src/store/tokenStore.js';

const NEXT = '/actions/set-next-subitem-status';
const FIRST = '/actions/set-first-subitem-status';
const LABELS = { 0: 'Working on it', 1: 'Done', 2: 'Stuck' };
const config = {
  signingSecret: 'signing-secret', publicBaseUrl: 'https://app.example.com', apiVersion: '2025-10',
  allowMissingAuth: false, allowInsecureJwt: false, apiToken: 'personal-token', logLevel: 'error', trustProxy: false,
  adminApiKey: 'admin-key-that-is-long-enough-123', encryptionKey: randomBytes(32),
  oauth: {
    clientId: 'id', clientSecret: 'client-secret', redirectUri: 'https://app.example.com/oauth/callback',
    authBaseUrl: 'https://auth.monday.test', forceInstall: true, refreshSkewMs: 300_000,
  },
};

// Board 1 holds the items; board 99 holds their subitems; board 2 has no subitems; item 10 has subitems 21, 22, 23.
let logSequence = 0;
function fakeMonday() {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const tick = () => new Date(clock += 1000).toISOString();
  const world = {
    items: { 10: ['21', '22', '23'], 11: [] },
    subs: Object.fromEntries(['21', '22', '23'].map((id) => [id, { id, name: `Sub ${id}`, parent: '10', label: null, updated: tick() }])),
    writes: [], tokens: [], calls: 0, activity: [],
    failures: [], // each entry replaces one API response; { applied: true } performs the call and then loses the response
    userSets(id, label) {
      Object.assign(this.subs[id], { label, updated: tick() });
      logSequence += 1;
      this.activity.push({
        id: `log-${logSequence}`, event: 'update_column_value', created_at: String(Date.now() * 1e4 + logSequence),
        data: JSON.stringify({ pulse_id: Number(id), column_type: 'color', column_id: 'status', value: { label: { index: label, text: LABELS[label] } } }),
      });
    },
  };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const sub = (id) => {
    const s = world.subs[id];
    return {
      id, name: s.name, updated_at: s.updated, board: { id: '99' },
      column_values: [{ id: 'status', type: 'status', text: s.label == null ? null : LABELS[s.label], index: s.label }],
    };
  };
  const statusColumn = { id: 'status', title: 'Status', type: 'status', settings: { labels: [
    ...Object.entries(LABELS).map(([id, label]) => ({ id: Number(id), label })), { id: 9, label: 'Retired', is_deactivated: true }, { id: 5, label: '' },
  ] } };
  const boards = {
    1: { id: '1', name: 'Board', columns: [{ ...statusColumn, id: 'item_status', title: 'Item status' }, { id: 'subitems', type: 'subtasks', settings: { boardIds: [99] } }] },
    2: { id: '2', name: 'Empty', columns: [{ id: 'name', type: 'name', settings: {} }] },
    99: { id: '99', name: 'Subitems', columns: [statusColumn, { id: 'text', title: 'Text', type: 'text', settings: {} }] },
  };
  function run(query, v) {
    if (query.includes('change_multiple_column_values')) {
      const label = JSON.parse(v.columnValues)[Object.keys(JSON.parse(v.columnValues))[0]].index;
      if (!(label in LABELS)) return { errors: [{ message: 'This status label does not exist' }] };
      world.writes.push({ item: v.itemId, board: v.boardId, label });
      world.userSets(v.itemId, label);
      return { data: { change_multiple_column_values: { id: v.itemId } } };
    }
    if (query.includes('activity_logs')) return { data: { boards: [{ activity_logs: v.boardIds[0] === '99' ? [...world.activity] : [] }] } };
    if (query.includes('items(ids')) {
      const id = v.itemIds[0];
      if (world.subs[id]) return { data: { items: [{ ...sub(id), board: { id: '99' }, parent_item: { id: world.subs[id].parent }, subitems: [] }] } };
      if (!world.items[id]) return { data: { items: [] } };
      return { data: { items: [{ id, name: `Item ${id}`, board: { id: '1' }, parent_item: null, subitems: world.items[id].map(sub), column_values: [] }] } };
    }
    if (query.includes('boards(ids')) return { data: { boards: boards[v.boardIds[0]] ? [boards[v.boardIds[0]]] : [] } };
    return { data: { boards: Object.values(boards) } };
  }
  world.fetchImpl = async (url, init) => {
    world.calls += 1;
    world.tokens.push(init.headers.Authorization);
    const { query, variables } = JSON.parse(init.body);
    const failure = world.failures.shift();
    if (failure?.applied) run(query, variables);
    if (failure?.network || failure?.applied) throw new Error('socket hang up');
    if (failure) return reply(failure.status, failure.body || {});
    return reply(200, run(query, variables));
  };
  return world;
}

async function withApp(fn, { auth } = {}) {
  resetChangeClaims();
  const world = fakeMonday();
  const monday = createMondayClient(config, { fetchImpl: world.fetchImpl, baseDelayMs: 1 });
  const authClient = createMondayAuthClient(config, {
    fetchImpl: auth || (async () => ({ ok: false, status: 400, text: async () => '{"error":"invalid_grant"}' })),
  });
  const store = createMemoryTokenStore();
  const tokens = createTokenService({ config, store, authClient, monday });
  const server = createApp({ config, monday, tokens, authClient }).listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const sign = (claims = {}, secret = config.signingSecret, options = {}) => jwt.sign({ accountId: 1, userId: 2, shortLivedToken: 'slt', ...claims }, secret, options);
  const send = async (path, body, authorization = sign()) => {
    const r = await fetch(base + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(authorization && { Authorization: authorization }) },
    });
    return { status: r.status, body: await r.json() };
  };
  const act = (path, inputFields, authorization) => send(path, { payload: { inputFields: { boardId: '1', columnId: 'status', statusValue: 1, ...inputFields } } }, authorization);
  try {
    await fn({ world, base, send, act, sign, store, tokens });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('template 1: each changed subitem updates the one after it, and the last one stops', async () => {
  await withApp(async ({ world, act }) => {
    for (const [changed, expected] of [['21', '22'], ['22', '23']]) {
      world.userSets(changed, 2);
      const r = await act(NEXT, { itemId: '10' });
      assert.equal(r.status, 200);
      assert.equal(r.body.outputFields.updatedSubitemId, expected);
      assert.equal(world.subs[expected].label, 1);
    }
    const last = await act(NEXT, { itemId: '10' }); // 23 was just written, so it is the most recent
    assert.equal(last.body.outputFields.skipped, true);
    assert.equal(world.writes.length, 2);
    assert.ok(world.writes.every((write) => write.board === '99'));
  });
});

test('template 1: subitems changed at the same moment each update their own next one', async () => {
  await withApp(async ({ world, act }) => {
    world.userSets('21', 2);
    world.userSets('22', 2);
    const results = await Promise.all([act(NEXT, { itemId: '10' }), act(NEXT, { itemId: '10' })]);
    assert.deepEqual(results.map((r) => r.body.outputFields.updatedSubitemId).sort(), ['22', '23']);
    assert.equal(world.writes.length, 2);
  });
});

test('template 1: without an activity log it falls back to the most recently updated subitem', async () => {
  await withApp(async ({ world, act }) => {
    world.userSets('21', 2);
    world.failures = [undefined, { status: 200, body: { errors: [{ message: 'no access' }] } }];
    assert.equal((await act(NEXT, { itemId: '10' })).body.outputFields.updatedSubitemId, '22');
  });
});

test('template 1: works when monday sends the subitem itself, or parent and subitem', async () => {
  await withApp(async ({ world, act }) => {
    assert.equal((await act(NEXT, { itemId: '21' })).body.outputFields.updatedSubitemId, '22');
    assert.equal((await act(NEXT, { parentItemId: '10', currentSubitemId: '22' })).body.outputFields.updatedSubitemId, '23');
    const moved = await act(NEXT, { parentItemId: '11', currentSubitemId: '22' });
    assert.equal(moved.status, 400);
    assert.match(moved.body.notificationErrorTitle, /not on this parent/);
    assert.equal(world.writes.length, 2);
  });
});

test('template 1: board order decides "next" after a reorder or a deletion', async () => {
  await withApp(async ({ world, act }) => {
    world.items[10] = ['23', '21', '22'];
    world.userSets('23', 2);
    assert.equal((await act(NEXT, { itemId: '10' })).body.outputFields.updatedSubitemId, '21');
    world.items[10] = ['23', '22'];
    world.userSets('23', 0);
    assert.equal((await act(NEXT, { itemId: '10' })).body.outputFields.updatedSubitemId, '22');
  });
});

test('template 1: only one subitem, no subitems, and no timestamps', async () => {
  await withApp(async ({ world, act }) => {
    world.items[10] = ['21'];
    assert.equal((await act(NEXT, { itemId: '10' })).body.outputFields.skipped, true);
    assert.equal((await act(NEXT, { itemId: '11' })).body.outputFields.skipped, true);
    world.items[10] = ['21', '22'];
    world.subs[21].updated = null;
    world.subs[22].updated = null;
    const unknown = await act(NEXT, { itemId: '10' });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.notificationErrorTitle, /Changed subitem not found/);
    assert.equal(world.writes.length, 0);
  });
});

test('template 1: a lost response is retried on the same subitem and never moves on to the next', async () => {
  await withApp(async ({ world, act }) => {
    world.userSets('21', 2);
    world.failures = [undefined, undefined, { applied: true }]; // item, activity log, then the write
    const r = await act(NEXT, { itemId: '10' });
    assert.equal(r.body.outputFields.updatedSubitemId, '22');
    assert.deepEqual([...new Set(world.writes.map((write) => write.item))], ['22']);
    assert.equal(world.subs[23].label, null);
  });
});

test('template 2: updates only the top subitem, follows reordering, and skips a repeat', async () => {
  await withApp(async ({ world, act }) => {
    assert.equal((await act(FIRST, { itemId: '10' })).body.outputFields.updatedSubitemId, '21');
    assert.equal((await act(FIRST, { itemId: '10' })).body.outputFields.skipped, true);
    assert.equal(world.subs[22].label, null);
    assert.equal(world.subs[23].label, null);
    world.items[10] = ['22', '21', '23'];
    assert.equal((await act(FIRST, { itemId: '10' })).body.outputFields.updatedSubitemId, '22');
    assert.equal((await act(FIRST, { itemId: '11' })).body.outputFields.skipped, true);
    assert.equal(world.writes.length, 2);
  });
});

test('both templates accept every label format, including label id 0', async () => {
  const formats = [0, '0', { value: 0, title: 'Working on it' }, { index: 0 }, '{"id":0,"label":"Working on it"}', { label: { index: 0, text: 'Working on it' } }];
  await withApp(async ({ world, act }) => {
    for (const path of [NEXT, FIRST]) {
      for (const statusValue of formats) {
        for (const id of ['22', '21']) world.userSets(id, 2);
        const r = await act(path, { itemId: '10', statusValue });
        assert.equal(r.body.outputFields?.skipped, false, `${path} ${JSON.stringify(statusValue)}`);
        assert.equal(world.writes.at(-1).label, 0);
      }
    }
  });
});

test('both templates explain missing or invalid settings and write nothing', async () => {
  await withApp(async ({ world, act, send }) => {
    world.userSets('21', 2); // the first subitem changed, so both templates have a target
    for (const path of [NEXT, FIRST]) {
      for (const statusValue of [null, '', '  ', {}, '{}', { value: null }]) {
        const r = await act(path, { itemId: '10', statusValue });
        assert.equal(r.status, 400, JSON.stringify(statusValue));
        assert.equal(r.body.notificationErrorTitle, 'Status label is missing');
        assert.equal(r.body.severityCode, 4000);
      }
      assert.match((await act(path, { itemId: '10', columnId: null })).body.notificationErrorTitle, /column is missing/);
      assert.match((await act(path, { itemId: null })).body.notificationErrorTitle, /is missing/);
      assert.match((await act(path, { itemId: '404' })).body.notificationErrorTitle, /Item not found/);
      assert.match((await act(path, { itemId: '10', statusValue: 77 })).body.notificationErrorDescription, /does not exist/);
      assert.equal((await send(path, {})).status, 400);
    }
    assert.equal(world.writes.length, 0);
  });
});

test('monday outages: brief ones recover, long ones are retryable, permission errors are final', async () => {
  await withApp(async ({ world, act }) => {
    world.failures = [{ status: 429 }, { status: 503 }];
    assert.equal((await act(FIRST, { itemId: '10' })).status, 200);
    world.failures = [{ network: true }, { network: true }, { network: true }];
    assert.equal((await act(FIRST, { itemId: '10' })).status, 502);
    world.failures = [{ status: 200, body: { errors: [{ message: 'User unauthorized to perform action' }] } }];
    const denied = await act(FIRST, { itemId: '10' });
    assert.equal(denied.status, 400);
    assert.match(denied.body.notificationErrorDescription, /unauthorized/);
  });
});

test('every monday endpoint rejects missing, forged, expired and unsigned tokens', async () => {
  await withApp(async ({ world, send, sign }) => {
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"accountId":1,"shortLivedToken":"x"}').toString('base64url')}.`;
    const bad = [null, 'garbage', sign({}, 'wrong'), sign({}, undefined, { expiresIn: -10 }), sign({}, undefined, { algorithm: 'HS512' }), none];
    const paths = [NEXT, FIRST, '/fields/boards', '/fields/item-status-columns', '/fields/item-status-labels', '/fields/subitem-status-columns', '/fields/subitem-status-labels', '/lifecycle/monday'];
    for (const path of paths) {
      for (const token of bad) assert.equal((await send(path, { type: 'uninstall', data: { account_id: 1 } }, token)).status, 401, `${path} ${token}`);
    }
    assert.equal(world.calls, 0);
  });
});

test('simultaneous tenants each use only their own token', async () => {
  await withApp(async ({ world, act, sign }) => {
    const ids = Array.from({ length: 20 }, (_, i) => i + 1);
    const results = await Promise.all(ids.map((id) => act(FIRST, { itemId: '10' }, `Bearer ${sign({ accountId: id, shortLivedToken: `slt-${id}` })}`)));
    assert.ok(results.every((r) => r.status === 200));
    assert.deepEqual([...new Set(world.tokens)].sort(), ids.map((id) => `slt-${id}`).sort());
  });
});

test('dropdowns: columns, active labels only, wrapped dependencies, and empty cases', async () => {
  await withApp(async ({ world, send }) => {
    const field = async (name, dependencyData) => {
      const r = await send(`/fields/${name}`, { payload: { dependencyData } });
      assert.equal(r.status, 200, name);
      return r.body;
    };
    assert.deepEqual(await field('subitem-status-columns', { boardId: 1 }), [{ title: 'Status', value: 'status' }]);
    assert.deepEqual(await field('subitem-status-columns', { boardId: { value: '1', fieldTypeKey: 7 } }), [{ title: 'Status', value: 'status' }]);
    assert.deepEqual(await field('item-status-columns', { boardId: 1 }), [{ title: 'Item status', value: 'item_status' }]);
    const labels = await field('subitem-status-labels', { boardId: 1, columnId: 'status' });
    assert.deepEqual(labels.map((option) => option.title), Object.values(LABELS));
    assert.deepEqual(JSON.parse(labels[0].value), { id: 0, label: 'Working on it' });
    assert.equal((await field('item-status-labels', { boardId: 1, columnId: 'item_status' })).length, 3);
    assert.equal((await field('boards')).length, 3);
    assert.deepEqual(await field('subitem-status-columns', { boardId: 2 }), []); // board without subitems
    assert.deepEqual(await field('subitem-status-columns', { boardId: 404 }), []);
    assert.deepEqual(await field('subitem-status-columns', null), []);
    assert.deepEqual(await field('subitem-status-labels', { boardId: 1 }), []);
    assert.deepEqual(await field('subitem-status-labels', { boardId: 1, columnId: 'gone' }), []);
    world.failures = [{ status: 401 }];
    assert.deepEqual(await field('subitem-status-columns', { boardId: 1 }), []);
  });
});

test('OAuth callback: expired state, rejected code, and escaped error text', async () => {
  await withApp(async ({ base, store }) => {
    const callback = (query, cookie = 'sa_oauth_nonce=n') => fetch(`${base}/oauth/callback?${new URLSearchParams(query)}`, { headers: { cookie } });
    const state = (expires) => seal(deriveKey(config.encryptionKey, 'oauth-state'), JSON.stringify({ v: 'v', n: 'n', e: expires }));
    const expired = await callback({ code: 'c', state: state(Date.now() - 1) });
    assert.equal(expired.status, 400);
    assert.match(await expired.text(), /Link expired/);
    const rejected = await callback({ code: 'used', state: state(Date.now() + 60_000) });
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /invalid_grant/);
    assert.equal((await callback({ code: 'c' })).status, 400);
    const xss = await (await callback({ error: '<script>alert(1)</script>' })).text();
    assert.equal(xss.includes('<script>'), false);
    assert.deepEqual(await store.list(), []);
  });
});

test('lifecycle: unknown tenant uninstall, repeat uninstall, reinstall, other events, missing account', async () => {
  await withApp(async ({ send, store }) => {
    const hook = (type, data) => send('/lifecycle/monday', { type, data }, jwt.sign({}, config.oauth.clientSecret));
    assert.equal((await hook('uninstall', { account_id: 7 })).body.tokensRevoked, false);
    assert.equal((await hook('install', { account_id: 7 })).body.status, 'pending_authorization');
    assert.equal((await hook('install', { account_id: 7 })).body.status, 'pending_authorization');
    assert.equal((await store.list()).length, 1);
    assert.equal((await hook('uninstall', { account_id: 7 })).status, 200);
    assert.equal((await hook('uninstall', { account_id: 7 })).status, 200);
    assert.equal(await store.get('7'), null);
    assert.equal((await hook('install', { account_id: 7 })).body.status, 'pending_authorization');
    assert.equal((await hook('app_subscription_renewed', { account_id: 7 })).body.ignored, true);
    assert.equal((await hook('install', {})).status, 200);
    assert.equal((await store.list()).length, 1);
  });
});

test('admin: wrong key, unknown tenant, and actions on a tenant without tokens', async () => {
  await withApp(async ({ base, tokens }) => {
    const admin = async (path, method = 'GET', key = config.adminApiKey) => {
      const r = await fetch(`${base}/admin/oauth${path}`, { method, headers: { 'x-admin-key': key } });
      return { status: r.status, body: await r.json() };
    };
    assert.equal((await admin('/accounts', 'GET', 'wrong')).status, 401);
    assert.deepEqual((await admin('/accounts')).body, { accounts: [] });
    assert.deepEqual((await admin('/accounts/404')).body, { connected: false });
    assert.equal((await admin('/accounts/404/refresh', 'POST')).status, 401);
    await tokens.recordInstall({ accountId: 8 });
    assert.equal((await admin('/accounts/8/refresh', 'POST')).status, 401);
    assert.equal((await admin('/accounts/8')).body.status, 'pending_authorization'); // unchanged by the failed refresh
    assert.equal((await admin('/migrate', 'POST')).status, 400);
  });
});
