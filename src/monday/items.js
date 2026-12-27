import { statusWriteValue } from '../domain/status.js';
import { AutomationError } from '../http/errors.js';

// The item's own `subitems` field returns subitems in board order.
// The subitems column value (SubtasksValue) can return them in a different order,
// so it is kept only as a fallback.
const ITEM_QUERY = `
  query ($itemIds: [ID!]!) {
    items(ids: $itemIds) {
      id
      name
      board { id }
      parent_item { id }
      subitems {
        id
        name
        updated_at
        board { id }
        column_values { id text type ... on StatusValue { index } }
      }
      column_values {
        id
        text
        type
        ... on SubtasksValue {
          subitems {
            id
            name
            updated_at
            board { id }
            column_values { id text type ... on StatusValue { index } }
          }
        }
      }
    }
  }
`;

function mapColumns(columnValues) {
  return (columnValues || [])
    .filter((column) => column?.id)
    .map((column) => ({
      id: String(column.id),
      text: column.text || '',
      type: column.type || null,
      labelId: column.index ?? null, // status columns only: the stable label id
    }));
}

function mapSubitem(subitem) {
  return {
    id: String(subitem.id),
    name: subitem.name || '',
    boardId: subitem.board?.id ? String(subitem.board.id) : null,
    updatedAt: subitem.updated_at || null,
    columns: mapColumns(subitem.column_values),
  };
}

function orderedSubitems(item) {
  if (Array.isArray(item.subitems) && item.subitems.length) {
    return item.subitems.filter((subitem) => subitem?.id);
  }
  const subtasks = (item.column_values || []).find(
    (column) => column.type === 'subtasks' && Array.isArray(column.subitems),
  );
  return (subtasks?.subitems || []).filter((subitem) => subitem?.id);
}

function mapItem(item) {
  if (!item) return null;
  return {
    id: String(item.id),
    name: item.name || '',
    boardId: item.board?.id ? String(item.board.id) : null,
    parentItemId: item.parent_item?.id ? String(item.parent_item.id) : null,
    columns: mapColumns(item.column_values),
    subitems: orderedSubitems(item).map(mapSubitem),
  };
}

export async function getItem(monday, token, itemId) {
  const data = await monday.query(token, ITEM_QUERY, { itemIds: [String(itemId)] });
  const item = mapItem(data.items?.[0]);
  if (!item) {
    throw new AutomationError({
      title: 'Item not found',
      description: `monday.com could not find item ${itemId}. It may have been deleted.`,
    });
  }
  return item;
}

export async function setStatus(monday, token, { boardId, itemId, columnId, status }) {
  const writeValue = statusWriteValue(status);
  if (!writeValue) {
    throw new AutomationError({
      title: 'Status is missing',
      description: 'Choose a status label for this automation.',
    });
  }
  if (!boardId) {
    throw new AutomationError({
      title: 'Subitem board is missing',
      description: 'This board has no subitem board yet. Add a subitem, then turn the automation on again.',
    });
  }
  const query = `
    mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
      change_multiple_column_values(
        board_id: $boardId
        item_id: $itemId
        column_values: $columnValues
      ) { id }
    }
  `;
  await monday.query(token, query, {
    boardId: String(boardId),
    itemId: String(itemId),
    columnValues: JSON.stringify({ [columnId]: writeValue }),
  });
}