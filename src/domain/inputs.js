import { parseStatusChoice } from './status.js';

function unwrapField(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const keys = Object.keys(raw);
  const wrapperKeys = ['value', 'title', 'fieldTypeKey', 'invalid'];
  if ('value' in raw && keys.every((key) => wrapperKeys.includes(key))) {
    return unwrapField(raw.value);
  }
  return raw;
}

export function asId(raw) {
  const value = unwrapField(raw);
  if (value == null || value === '') return null;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (typeof value === 'object') {
    if (value.id != null && value.id !== '') return String(value.id);
    if (value.columnId != null && value.columnId !== '') {
      const nested = typeof value.columnId === 'object' ? asId(value.columnId) : String(value.columnId);
      if (nested) return nested;
    }
    if (value.boardId != null && value.boardId !== '') return String(value.boardId);
  }
  return null;
}

/**
 * monday's built-in Item field can arrive as a number, a string, { value },
 * { itemId, boardId }, { pulseId } or { item: { id } }. Item keys are checked
 * before boardId so an item is never mistaken for its board.
 */
export function asItemId(raw) {
  const value = unwrapField(raw);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['itemId', 'pulseId', 'item', 'id']) {
      if (value[key] != null && value[key] !== '') {
        const nested = typeof value[key] === 'object' ? asItemId(value[key]) : String(value[key]);
        if (nested) return nested;
      }
    }
    return null;
  }
  return asId(value);
}

export function readPayloadFields(body = {}) {
  const payload = body.payload || body;
  return {
    ...(payload.inboundFieldValues || {}),
    ...(payload.inputFields || {}),
  };
}

function boardIdInside(raw) {
  const value = unwrapField(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidates = [value.boardId, value.board_id, value.board?.id, value.board?.boardId];
  for (const candidate of candidates) {
    const id = asId(candidate);
    if (id) return id;
  }
  return null;
}

function contextBoardId(body = {}) {
  const payload = body.payload || body;
  const context = payload.context || body.context || {};
  const runtime = body.runtimeMetadata || payload.runtimeMetadata || {};
  const explicit = asId(payload.boardId)
    || asId(context.boardId)
    || asId(context.board)
    || asId(runtime.boardId)
    || asId(payload.dependencyData?.boardId);
  if (explicit) return explicit;
  const columnCarriers = [
    payload.dependencyData?.columnId,
    payload.inboundFieldValues?.columnId,
    payload.inputFields?.columnId,
    payload.columnId,
  ];
  for (const carrier of columnCarriers) {
    const nested = boardIdInside(carrier);
    if (nested) return nested;
  }
  return null;
}

export function readAutomationInput(body = {}) {
  const fields = readPayloadFields(body);
  return {
    boardId: asId(fields.boardId) || contextBoardId(body),
    // monday may rename the built-in subitem status column key to subitemStatusColumnId
    // when the action is re-saved in Developer Center; accept both.
    columnId: asId(fields.columnId ?? fields.subitemStatusColumnId),
    status: parseStatusChoice(
      fields.statusValue ?? fields.subitemStatusColumnValue ?? fields.subitemColumnValue ?? fields.status,
    ),
    itemId: asItemId(fields.itemId),
    parentItemId: asItemId(fields.parentItemId),
    currentSubitemId: asItemId(fields.currentSubitemId),
  };
}

export function dependencyValue(body, key) {
  const payload = body?.payload || body || {};
  if (key === 'boardId') {
    const fromContext = contextBoardId(body);
    if (fromContext) return fromContext;
  }
  const sources = [
    payload.dependencyData,
    payload,
    payload.context,
    payload.inboundFieldValues,
    payload.inputFields,
    body.runtimeMetadata,
  ];
  for (const source of sources) {
    if (source && source[key] != null && source[key] !== '') return source[key];
  }
  return null;
}