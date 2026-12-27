import { parseSettings, statusLabelsFromSettings } from '../domain/status.js';

const BOARD_FIELDS_SETTINGS = `
  id
  name
  columns {
    id
    title
    type
    settings
  }
`;

const BOARD_FIELDS_SETTINGS_STR = `
  id
  name
  columns {
    id
    title
    type
    settings_str
  }
`;

function columnSettings(column) {
  if (column.settings != null) return parseSettings(column.settings);
  return parseSettings(column.settings_str);
}

export async function getBoard(monday, token, boardId) {
  const variables = { boardIds: [String(boardId)] };
  try {
    const data = await monday.query(
      token,
      `query ($boardIds: [ID!]!) { boards(ids: $boardIds) { ${BOARD_FIELDS_SETTINGS} } }`,
      variables,
    );
    return data.boards?.[0] || null;
  } catch (error) {
    if (!/settings/i.test(error.message)) throw error;
    const data = await monday.query(
      token,
      `query ($boardIds: [ID!]!) { boards(ids: $boardIds) { ${BOARD_FIELDS_SETTINGS_STR} } }`,
      variables,
    );
    return data.boards?.[0] || null;
  }
}

export function subitemBoardIdFromBoard(board) {
  const column = (board?.columns || []).find((entry) => entry.type === 'subtasks' || entry.id === 'subitems');
  const settings = columnSettings(column || {});
  const boardIds = settings.boardIds || settings.board_ids || [];
  if (!Array.isArray(boardIds) || boardIds.length === 0) return null;
  return String(boardIds[0]);
}

export async function listBoards(monday, token) {
  try {
    const data = await monday.query(token, 'query { boards(limit: 100, state: active) { id name } }');
    return data.boards || [];
  } catch (error) {
    if (!/state/i.test(error.message)) throw error;
    const data = await monday.query(token, 'query { boards(limit: 100) { id name } }');
    return data.boards || [];
  }
}

export function statusColumns(board) {
  return (board?.columns || [])
    .filter((column) => column.type === 'status' || column.type === 'color')
    .map((column) => ({
      id: String(column.id),
      title: column.title,
      labels: statusLabelsFromSettings(columnSettings(column)),
    }));
}

export async function listStatusColumns(monday, token, boardId) {
  const board = await getBoard(monday, token, boardId);
  if (!board) return [];
  return statusColumns(board);
}

export async function listSubitemStatusColumns(monday, token, parentBoardId) {
  const parent = await getBoard(monday, token, parentBoardId);
  const subitemBoardId = subitemBoardIdFromBoard(parent);
  if (!subitemBoardId) return [];
  return listStatusColumns(monday, token, subitemBoardId);
}

export async function labelsForColumn(monday, token, boardId, columnId) {
  const columns = await listStatusColumns(monday, token, boardId);
  return columns.find((column) => column.id === String(columnId))?.labels || [];
}

export async function labelsForSubitemColumn(monday, token, parentBoardId, columnId) {
  const parent = await getBoard(monday, token, parentBoardId);
  const subitemBoardId = subitemBoardIdFromBoard(parent);
  if (!subitemBoardId) return [];
  return labelsForColumn(monday, token, subitemBoardId, columnId);
}
