import { AutomationError, MondayError } from '../http/errors.js';
import { columnText, firstSubitem, nextSubitem } from '../domain/siblings.js';
import { getItem, setStatus } from '../monday/items.js';
import { claimChangedSubitem, rememberOwnWrite } from './changedSubitem.js';

const noop = () => {};

function detail(trace, message, data) {
  (trace.debug || trace)(message, data);
}

function sameLabel(item, columnId, status) {
  // monday's built-in status fields send only the label id; this app's own fields send both.
  if (!status?.label) {
    const column = (item.columns || []).find((entry) => entry.id === String(columnId));
    return status?.id != null && column?.labelId != null && Number(column.labelId) === Number(status.id);
  }
  return columnText(item, columnId).trim().toLowerCase() === status.label.trim().toLowerCase();
}

// Uses the column monday sent. When monday sent none, falls back to the subitem board's
// status column: the only one, or the one with id "status". Otherwise asks for a column.
function resolveColumnId(target, input, trace) {
  if (input.columnId) return String(input.columnId);
  const statusColumns = (target.columns || []).filter((column) => column.type === 'status' || column.type === 'color');
  const chosen = statusColumns.length === 1
    ? statusColumns[0]
    : statusColumns.find((column) => column.id === 'status');
  if (!chosen) {
    throw new AutomationError({
      title: 'Status column is missing',
      description: 'monday sent no subitem status column and the subitem board has several. Delete this automation and add it again from the template.',
    });
  }
  detail(trace, 'no column sent; using the subitem board status column', { columnId: chosen.id });
  return chosen.id;
}

function skipped(reason, status, target = null) {
  return {
    updatedSubitemId: target?.id || '',
    updatedSubitemName: target?.name || '',
    statusLabel: status?.label || '',
    skipped: true,
    reason,
  };
}

function updated(target, status) {
  return {
    updatedSubitemId: target.id,
    updatedSubitemName: target.name,
    statusLabel: status?.label || '',
    skipped: false,
  };
}

function describeSubitems(subitems, columnId) {
  return (subitems || []).map((subitem, position) => ({
    position: position + 1,
    id: subitem.id,
    name: subitem.name,
    updatedAt: subitem.updatedAt,
    status: columnId ? columnText(subitem, columnId) : null,
  }));
}

async function parentWithSubitems(monday, token, parentItemId) {
  if (!parentItemId) {
    throw new AutomationError({
      title: 'Parent item is missing',
      description: 'The trigger did not send a parent item. Check the template field mapping.',
    });
  }
  return getItem(monday, token, parentItemId);
}

function mostRecentlyUpdated(subitems) {
  let latest = null;
  let latestTime = -Infinity;
  for (const subitem of subitems || []) {
    const time = Date.parse(subitem.updatedAt || '');
    if (Number.isNaN(time)) continue;
    if (time >= latestTime) {
      latest = subitem;
      latestTime = time;
    }
  }
  return latest;
}

// monday's native "When subitem status changes" trigger sends the PARENT item as itemId. The changed subitem
// then comes from the activity log, or, when the log cannot tell, is the most recently updated one.
async function resolveChangedSubitem(monday, token, input, trace) {
  const givenId = input.currentSubitemId || input.itemId;
  if (!givenId) {
    throw new AutomationError({
      title: 'Subitem is missing',
      description: 'The trigger did not send an item. Check the template field mapping.',
    });
  }

  if (input.parentItemId) {
    detail(trace, 'parent and subitem were both sent', { parentItemId: input.parentItemId, changedId: givenId });
    const parent = await parentWithSubitems(monday, token, input.parentItemId);
    return { parent, changedId: String(givenId) };
  }

  const given = await getItem(monday, token, givenId);
  detail(trace, 'loaded the item sent by the trigger', {
    id: given.id,
    name: given.name,
    parentItemId: given.parentItemId,
    subitemCount: given.subitems.length,
  });

  if (given.parentItemId) {
    detail(trace, 'item is a subitem; loading its parent', { parentItemId: given.parentItemId });
    const parent = await parentWithSubitems(monday, token, given.parentItemId);
    return { parent, changedId: given.id };
  }

  detail(trace, 'item is a parent (monday native subitem trigger)');
  if (!given.subitems.length) return { parent: given, changedId: null };

  // Several subitems can change at once; the activity log says which one this run belongs to.
  const claim = await claimChangedSubitem(monday, token, given, { trace: trace.debug || trace });
  if (claim) return { parent: given, changedId: claim.subitemId, inferred: true, release: claim.release };

  const changed = mostRecentlyUpdated(given.subitems);
  if (!changed) {
    throw new AutomationError({
      title: 'Changed subitem not found',
      description: 'Could not tell which subitem changed. Try changing the subitem status again.',
    });
  }
  detail(trace, 'changed subitem = most recently updated', { id: changed.id, name: changed.name, updatedAt: changed.updatedAt });
  return { parent: given, changedId: changed.id, inferred: true };
}

async function writeStatus(monday, token, target, input, trace) {
  const columnId = resolveColumnId(target, input, trace);
  if (sameLabel(target, columnId, input.status)) {
    detail(trace, 'target already has this label; no write', { id: target.id, name: target.name, label: input.status.label });
    return skipped('Target subitem already has this label', input.status, target);
  }
  detail(trace, 'writing status', {
    subitemId: target.id,
    subitemName: target.name,
    subitemBoardId: target.boardId,
    columnId,
    status: input.status,
  });
  // Registered before the write, so a run reading the activity log meanwhile knows this change is ours.
  const forgetWrite = rememberOwnWrite(target.id, input.status);
  try {
    await setStatus(monday, token, {
      boardId: target.boardId,
      itemId: target.id,
      columnId,
      status: input.status,
    });
  } catch (error) {
    forgetWrite();
    throw error;
  }
  detail(trace, 'status written', { subitemId: target.id, label: input.status?.label });
  return updated(target, input.status);
}

function rethrowAction(error) {
  if (error instanceof AutomationError) throw error;
  if (error instanceof MondayError && error.transient) throw error;
  throw new AutomationError({
    title: 'Could not update the subitem',
    description: error.message || 'monday.com rejected the status update.',
  });
}

export async function runSetNextSubitemStatus(monday, token, input, trace = noop) {
  let release = null;
  let wrote = false;
  try {
    const resolved = await resolveChangedSubitem(monday, token, input, trace);
    const { parent, changedId, inferred } = resolved;
    release = resolved.release || null;
    detail(trace, 'subitems in board order', describeSubitems(parent.subitems, input.columnId));

    if (!changedId) {
      detail(trace, 'item has no subitems; nothing to change');
      return skipped('Item has no subitems', input.status);
    }

    const found = nextSubitem(parent.subitems, changedId);
    if (found.error === 'missing') {
      throw new AutomationError({
        title: 'Subitem is not on this parent',
        description: 'The subitem that changed is no longer under its parent item.',
      });
    }
    if (found.error === 'last') {
      detail(trace, 'changed subitem is the last one; nothing to change', { changedId });
      return skipped('Changed subitem is the last one', input.status);
    }

    detail(trace, 'next subitem selected', { id: found.item.id, name: found.item.name });
    try {
      wrote = true; // from here a retry could double-apply, so the claim is kept
      return await writeStatus(monday, token, found.item, input, trace);
    } catch (error) {
      // The write may have been applied even though the response was lost. A monday-side retry would
      // then see the target as the most recently updated subitem and change the one after it,
      // so report a final failure instead of a retryable one.
      if (inferred && error instanceof MondayError && error.transient) {
        throw new AutomationError({
          title: 'Could not confirm the subitem update',
          description: `monday.com did not confirm the status change on "${found.item.name}". Check that subitem and set its status if needed.`,
        });
      }
      throw error;
    }
  } catch (error) {
    // Failed before writing: let monday's retry claim the same change again.
    if (release && !wrote) release();
    rethrowAction(error);
  }
}

export async function runSetFirstSubitemStatus(monday, token, input, trace = noop) {
  try {
    const parentId = input.parentItemId || input.itemId;
    detail(trace, 'loading item', { itemId: parentId });
    const parent = await parentWithSubitems(monday, token, parentId);
    detail(trace, 'subitems in board order', describeSubitems(parent.subitems, input.columnId));

    const found = firstSubitem(parent.subitems);
    if (found.error) {
      detail(trace, 'item has no subitems; nothing to change', { itemId: parent.id, name: parent.name });
      return skipped('Item has no subitems', input.status);
    }

    detail(trace, 'first subitem selected', { id: found.item.id, name: found.item.name });
    return await writeStatus(monday, token, found.item, input, trace);
  } catch (error) {
    rethrowAction(error);
  }
}