import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { claimChangedSubitem, rememberOwnWrite, resetChangeClaims } from '../src/services/changedSubitem.js';

const parent = { id: '10', subitems: ['21', '22', '23'].map((id) => ({ id, boardId: '99' })) };
const options = { retryDelayMs: 1 };
let sequence = 0;

function entry(subitemId, index, { ageMs = 0, ...overrides } = {}) {
  sequence += 1;
  return {
    id: `log-${sequence}`,
    event: 'update_column_value',
    created_at: String(Math.round((Date.now() - ageMs) * 1e4) + sequence),
    data: JSON.stringify({ pulse_id: Number(subitemId), column_type: 'color', column_id: 'status', value: { label: { index, text: `L${index}` } }, ...overrides }),
  };
}

// Each read returns the next response; the last one repeats.
function fakeMonday(...responses) {
  const calls = [];
  return {
    calls,
    async query(token, query, variables, limits) {
      calls.push({ token, variables, limits });
      const response = responses[Math.min(calls.length, responses.length) - 1];
      if (response instanceof Error) throw response;
      return { boards: [{ activity_logs: response }] };
    },
  };
}

beforeEach(resetChangeClaims);

test('simultaneous changes: each run claims a different subitem', async () => {
  const monday = fakeMonday([entry('21', 1), entry('22', 1)]);
  const claims = await Promise.all([1, 2].map(() => claimChangedSubitem(monday, 't', parent, options)));
  assert.deepEqual(claims.map((claim) => claim.subitemId).sort(), ['21', '22']);
  assert.equal(await claimChangedSubitem(monday, 't', parent, options), null);
  assert.deepEqual(monday.calls[0].variables.boardIds, ['99']);
  assert.deepEqual(monday.calls[0].variables.itemIds, ['21', '22', '23']);
});

test("the app's own write is not mistaken for a person's change", async () => {
  const byPerson = [entry('21', 1), entry('22', 1)];
  rememberOwnWrite('23', { id: 0 });
  const monday = fakeMonday([...byPerson, entry('23', 0)]);
  assert.equal((await claimChangedSubitem(monday, 't', parent, options)).subitemId, '22');
  assert.equal((await claimChangedSubitem(monday, 't', parent, options)).subitemId, '21');
  // Only the app's own change is left: it is used when that change itself started a run.
  assert.equal((await claimChangedSubitem(monday, 't', parent, options)).subitemId, '23');
});

test('a failed write is forgotten, and a released claim can be claimed again', async () => {
  const forget = rememberOwnWrite('22', { id: 1, label: 'L1' });
  forget();
  const monday = fakeMonday([entry('21', 1), entry('22', 1)]);
  const claim = await claimChangedSubitem(monday, 't', parent, options);
  assert.equal(claim.subitemId, '22');
  claim.release();
  assert.equal((await claimChangedSubitem(monday, 't', parent, options)).subitemId, '22');
});

test('a late log entry is found on the second read', async () => {
  const monday = fakeMonday([], [entry('21', 1)]);
  assert.equal((await claimChangedSubitem(monday, 't', parent, options)).subitemId, '21');
  assert.equal(monday.calls.length, 2);
});

test('irrelevant, old and malformed entries are ignored', async () => {
  const monday = fakeMonday([
    entry('21', 1, { ageMs: 60_000 }),
    entry('999', 1),
    entry('21', 1, { column_type: 'text' }),
    { ...entry('21', 1), event: 'create_pulse' },
    { ...entry('21', 1), data: '{broken' },
    { ...entry('21', 1), data: null },
  ]);
  assert.equal(await claimChangedSubitem(monday, 't', parent, options), null);
});

test('no usable log: returns null so the caller can fall back', async () => {
  const failing = fakeMonday(new Error('no access'));
  assert.equal(await claimChangedSubitem(failing, 't', parent, options), null);
  assert.equal(failing.calls.length, 1);
  assert.equal(failing.calls[0].limits.attempts, 1); // must not use up the time monday allows for an action
  assert.equal(await claimChangedSubitem(failing, 't', { subitems: [] }, options), null);
  assert.equal(failing.calls.length, 1);
});

test('every source file and script resolves its imports', async () => {
  const { readdirSync, readFileSync, existsSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const root = join(import.meta.dirname, '..');
  for (const folder of ['src', 'scripts']) {
    for (const name of readdirSync(join(root, folder), { recursive: true })) {
      if (!/\.m?js$/.test(name)) continue;
      const file = join(root, folder, name);
      for (const [, target] of readFileSync(file, 'utf8').matchAll(/from\s+'(\.[^']+)'/g)) {
        assert.ok(existsSync(join(dirname(file), target)), `${name} imports ${target}`);
      }
    }
  }
});
