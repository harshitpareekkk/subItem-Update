import { Router } from 'express';
import { createAuthenticator } from '../http/auth.js';
import { HttpError } from '../http/errors.js';
import { debug, log, logError, newRunId } from '../lib/log.js';
import { asId, dependencyValue } from '../domain/inputs.js';
import {
  labelsForColumn,
  labelsForSubitemColumn,
  listBoards,
  listStatusColumns,
  listSubitemStatusColumns,
} from '../monday/boards.js';

const columnOption = (column) => ({ title: column.title, value: column.id });
const labelOption = (label) => ({
  title: label.label,
  value: JSON.stringify({ id: label.id, label: label.label }),
});

export function createFieldRouter({ config, monday, auth = createAuthenticator({ config }) }) {
  const router = Router();

  function fieldRoute(name, load) {
    return async (req, res, next) => {
      const runId = newRunId('field');
      const trace = (message, data) => log(runId, message, data);
      const started = Date.now();
      try {
        trace(`field options requested: ${name}`);
        debug(runId, 'request body', req.body || {});
        const { token, source } = await auth(req);
        trace('JWT verified', { tokenSource: source });
        const rows = await load(req.body || {}, token, trace);
        trace(`responding with ${rows.length} option(s) in ${Date.now() - started} ms`);
        debug(runId, 'options', rows.map((row) => row.title));
        res.status(200).json(rows);
      } catch (error) {
        logError(runId, `field ${name} failed after ${Date.now() - started} ms`, error);
        // Authentication and configuration failures keep their status. For anything else the
        // automation builder needs a list, or its dropdown stays in a loading state.
        if (error instanceof HttpError) next(error);
        else res.status(200).json([]);
      }
    };
  }

  router.post('/boards', fieldRoute('boards', async (body, token) => {
    const boards = await listBoards(monday, token);
    return boards.map((board) => ({ title: board.name, value: String(board.id) }));
  }));

  router.post('/item-status-columns', fieldRoute('item status columns', async (body, token, trace) => {
    const boardId = asId(dependencyValue(body, 'boardId'));
    trace('resolved dependencies', { boardId });
    if (!boardId) return [];
    const columns = await listStatusColumns(monday, token, boardId);
    return columns.map(columnOption);
  }));

  router.post('/subitem-status-columns', fieldRoute('subitem status columns', async (body, token, trace) => {
    const boardId = asId(dependencyValue(body, 'boardId'));
    trace('resolved dependencies', { boardId });
    if (!boardId) return [];
    const columns = await listSubitemStatusColumns(monday, token, boardId);
    return columns.map(columnOption);
  }));

  router.post('/item-status-labels', fieldRoute('item status labels', async (body, token, trace) => {
    const boardId = asId(dependencyValue(body, 'boardId'));
    const columnId = asId(dependencyValue(body, 'columnId'));
    trace('resolved dependencies', { boardId, columnId });
    if (!boardId || !columnId) return [];
    const labels = await labelsForColumn(monday, token, boardId, columnId);
    return labels.map(labelOption);
  }));

  router.post('/subitem-status-labels', fieldRoute('subitem status labels', async (body, token, trace) => {
    const boardId = asId(dependencyValue(body, 'boardId'));
    const columnId = asId(dependencyValue(body, 'columnId'));
    trace('resolved dependencies', { boardId, columnId });
    if (!boardId || !columnId) return [];
    let labels = await labelsForSubitemColumn(monday, token, boardId, columnId);
    if (!labels.length) {
      trace('no labels on the subitem board column; trying the parent board column');
      labels = await labelsForColumn(monday, token, boardId, columnId);
    }
    return labels.map(labelOption);
  }));

  return router;
}