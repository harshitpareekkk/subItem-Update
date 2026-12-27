import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { dependencyValue, readAutomationInput } from '../src/domain/inputs.js';
import { firstSubitem, nextSubitem } from '../src/domain/siblings.js';
import {
  parseStatusChoice,
  statusLabelsFromSettings,
  statusWriteValue,
} from '../src/domain/status.js';
import { runSetFirstSubitemStatus, runSetNextSubitemStatus } from '../src/services/actions.js';

const config = {
  appId: '100',
  signingSecret: 'test-secret',
  publicBaseUrl: 'https://automations.example.com',
  apiVersion: '2025-10',
  allowMissingAuth: true,
  allowInsecureJwt: false,
  apiToken: 'token',
  logPayloads: false,
  logLevel: 'warn',
  trustProxy: false,
  oauth: {},
};

test('status writes use the stable label id, not the display index', () => {
  const labels = statusLabelsFromSettings({
    labels: [
      { id: 1, index: 0, label: 'Done', is_deactivated: false },
      { id: 0, index: 1, label: 'Working on it', is_deactivated: false },
      { id: 2, index: 2, label: 'Old', is_deactivated: true },
    ],
  });
  assert.deepEqual(labels.map((label) => label.label), ['Done', 'Working on it']);
  assert.deepEqual(statusWriteValue(labels[0]), { index: 1 });
});

test('legacy status settings use the object key as the label id', () => {
  const labels = statusLabelsFromSettings({
    labels: { 0: 'Working on it', 1: 'Done' },
  });
  assert.deepEqual(labels, [
    { id: 0, label: 'Working on it' },
    { id: 1, label: 'Done' },
  ]);
});

test('field wrappers and recipe values normalize to ids and status choices', () => {
  const input = readAutomationInput({
    payload: {
      boardId: 555,
      inputFields: {
        columnId: { value: 'status', title: 'Status' },
        statusValue: JSON.stringify({ id: 1, label: 'Done' }),
        itemId: { value: '21' },
        parentItemId: { id: '10' },
      },
    },
  });
  assert.equal(input.boardId, '555');
  const fromContext = readAutomationInput({
    payload: { boardId: 18392419286, inputFields: {} },
  });
  assert.equal(fromContext.boardId, '18392419286');
  assert.equal(input.columnId, 'status');
  assert.deepEqual(input.status, { id: 1, label: 'Done' });
  assert.equal(input.itemId, '21');
  assert.equal(input.parentItemId, '10');
  assert.deepEqual(parseStatusChoice('Done'), { id: null, label: 'Done' });
});

test('label requests use the board stored on the column when boardId is not a dependency', () => {
  const boardId = dependencyValue({
    payload: {
      boardId: 18392419286,
      dependencyData: {
        columnId: { value: { id: 'status', title: 'Status', board_id: 999 } },
      },
    },
  }, 'boardId');
  assert.equal(String(boardId), '18392419286');

  const fromColumn = dependencyValue({
    payload: {
      dependencyData: {
        columnId: { value: { id: 'status', board_id: 777001 } },
      },
    },
  }, 'boardId');
  assert.equal(fromColumn, '777001');
});

test('next subitem follows board order and stops on the last one', () => {
  const subitems = [{ id: '1' }, { id: '2' }, { id: '3' }];
  assert.equal(nextSubitem(subitems, '1').item.id, '2');
  assert.equal(nextSubitem(subitems, '3').error, 'last');
  assert.equal(nextSubitem(subitems, '9').error, 'missing');
  assert.equal(firstSubitem([]).error, 'none');
  assert.equal(firstSubitem(subitems).item.id, '1');
});

test('set next subitem status updates the following subitem', async () => {
  const writes = [];
  const monday = fakeItems({
    parentId: '10',
    subitems: [
      { id: '21', name: 'First', text: 'Working on it' },
      { id: '22', name: 'Second', text: 'Stuck' },
    ],
    writes,
  });
  const output = await runSetNextSubitemStatus(monday, 'token', {
    currentSubitemId: '21',
    parentItemId: '10',
    columnId: 'status',
    status: { id: 1, label: 'Done' },
  });
  assert.equal(output.updatedSubitemId, '22');
  assert.equal(output.skipped, false);
  const written = JSON.parse(writes[0].columnValues);
  assert.deepEqual(written.status, { index: 1 });
  assert.equal(writes[0].itemId, '22');
  assert.equal(writes[0].boardId, '99');
});

test('set next subitem status skips the last subitem without failing', async () => {
  const writes = [];
  const monday = fakeItems({
    parentId: '10',
    subitems: [{ id: '21', name: 'Only', text: 'Working on it' }],
    writes,
  });
  const output = await runSetNextSubitemStatus(monday, 'token', {
    currentSubitemId: '21',
    parentItemId: '10',
    columnId: 'status',
    status: { id: 1, label: 'Done' },
  });
  assert.equal(output.skipped, true);
  assert.match(output.reason, /last/);
  assert.equal(writes.length, 0);
});

test('set next subitem status works when monday sends the parent item', async () => {
  const writes = [];
  const monday = fakeItems({
    parentId: '10',
    subitems: [
      { id: '21', name: 'First', text: 'Done', updatedAt: '2026-10-04T10:00:00Z' },
      { id: '22', name: 'Second', text: 'Done', updatedAt: '2026-10-04T10:05:00Z' },
      { id: '23', name: 'Third', text: '', updatedAt: '2026-10-04T10:01:00Z' },
    ],
    writes,
  });
  // monday's native "When subitem status changes" trigger sends only the parent item id.
  const output = await runSetNextSubitemStatus(monday, 'token', {
    itemId: '10',
    columnId: 'status',
    status: { id: 0, label: 'Working on it' },
  });
  assert.equal(output.skipped, false);
  assert.equal(output.updatedSubitemId, '23');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].itemId, '23');
});

test('set next subitem status skips an item with no subitems', async () => {
  const writes = [];
  const monday = fakeItems({ parentId: '10', subitems: [], writes });
  const output = await runSetNextSubitemStatus(monday, 'token', {
    itemId: '10',
    columnId: 'status',
    status: { id: 1, label: 'Done' },
  });
  assert.equal(output.skipped, true);
  assert.match(output.reason, /no subitems/);
  assert.equal(writes.length, 0);
});

test('set first subitem status skips a write when the label is already set', async () => {
  const writes = [];
  const monday = fakeItems({
    parentId: '10',
    subitems: [{ id: '21', name: 'First', text: 'Done' }],
    writes,
  });
  const output = await runSetFirstSubitemStatus(monday, 'token', {
    parentItemId: '10',
    columnId: 'status',
    status: { id: 1, label: 'Done' },
  });
  assert.equal(output.skipped, true);
  assert.equal(writes.length, 0);
});

test('set first subitem status skips an item with no subitems', async () => {
  const writes = [];
  const monday = fakeItems({ parentId: '10', subitems: [], writes });
  const output = await runSetFirstSubitemStatus(monday, 'token', {
    itemId: '10',
    columnId: 'status',
    status: { id: 1, label: 'Done' },
  });
  assert.equal(output.skipped, true);
  assert.match(output.reason, /no subitems/);
  assert.equal(writes.length, 0);
});

test('subitems follow board order, not the subitems column order', async () => {
  const writes = [];
  // The subitems column returns 23 first; the board shows 21 first.
  const monday = fakeItems({
    parentId: '10',
    subitems: [
      { id: '23', name: 'test 3', text: '' },
      { id: '21', name: 'test1', text: '' },
      { id: '22', name: 'test 2', text: '' },
    ],
    boardOrder: ['21', '22', '23'],
    writes,
  });
  const output = await runSetFirstSubitemStatus(monday, 'token', {
    itemId: '10',
    columnId: 'status',
    status: { id: 0, label: 'Working on it' },
  });
  assert.equal(output.updatedSubitemId, '21');
  assert.equal(writes[0].itemId, '21');
});

function fakeItems({ parentId, subitems, writes, boardOrder = null }) {
  const toApi = (subitem) => ({
    id: subitem.id,
    name: subitem.name,
    updated_at: subitem.updatedAt || null,
    board: { id: '99' },
    column_values: [{ id: 'status', text: subitem.text, type: 'status' }],
  });
  return {
    async query(token, query, variables) {
      if (query.includes('change_multiple_column_values')) {
        writes.push(variables);
        return { change_multiple_column_values: { id: variables.itemId } };
      }
      const itemLevel = boardOrder
        ? boardOrder.map((id) => toApi(subitems.find((subitem) => subitem.id === id)))
        : [];
      return {
        items: [{
          id: parentId,
          name: 'Parent',
          board: { id: '1' },
          parent_item: null,
          subitems: itemLevel,
          column_values: [{
            id: 'subitems',
            text: '',
            type: 'subtasks',
            subitems: subitems.map(toApi),
          }],
        }],
      };
    },
  };
}

test('http: health, security headers, unknown and removed legacy routes', async () => {
  const app = createApp({ config: { ...config, allowMissingAuth: false }, monday: { query: async () => ({}) } });
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('x-powered-by'), null);
    for (const path of ['/hooks/monday', '/triggers/subitem-status/subscribe', '/nope']) {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(response.status, 404, path);
    }
    const unsigned = await fetch(`${base}/actions/set-next-subitem-status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(unsigned.status, 401);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
