import { Router } from 'express';
import { isBlankStatus } from '../domain/status.js';
import { readAutomationInput } from '../domain/inputs.js';
import { AutomationError } from '../http/errors.js';
import { createAuthenticator } from '../http/auth.js';
import { debug, log, logError, newRunId } from '../lib/log.js';
import { runSetFirstSubitemStatus, runSetNextSubitemStatus } from '../services/actions.js';

function requireWriteInput(input) {
  if (!input.columnId) {
    throw new AutomationError({
      title: 'Status column is missing',
      description: 'Choose the subitem status column this action should update.',
    });
  }
  if (isBlankStatus(input.status)) {
    throw new AutomationError({
      title: 'Status label is missing',
      description: 'monday sent no status label for the subitem. If a label looks selected, delete this automation and add it again from the template instead of editing it.',
    });
  }
}

export function createActionRouter({ config, monday, auth = createAuthenticator({ config }) }) {
  const router = Router();

  function actionRoute(name, prefix, run) {
    return async (req, res, next) => {
      const runId = newRunId(prefix);
      const trace = (message, data) => log(runId, message, data);
      trace.debug = (message, data) => debug(runId, message, data);
      const started = Date.now();
      try {
        trace(`action called: ${name}`);
        trace.debug('request body', req.body || {});
        const { session, token, source } = await auth(req);
        trace('JWT verified', { tokenSource: source, accountId: session.accountId });
        const input = readAutomationInput(req.body || {});
        trace.debug('parsed input', input);
        requireWriteInput(input);
        const outputFields = await run(monday, token, input, trace);
        trace(`done in ${Date.now() - started} ms; responding 200`, {
          updatedSubitemId: outputFields.updatedSubitemId,
          skipped: outputFields.skipped,
          reason: outputFields.reason,
        });
        res.status(200).json({ outputFields });
      } catch (error) {
        logError(runId, `${name} failed after ${Date.now() - started} ms`, error);
        next(error);
      }
    };
  }

  router.post('/set-next-subitem-status', actionRoute('set next subitem status', 'next', runSetNextSubitemStatus));
  router.post('/set-first-subitem-status', actionRoute('change the first subitem status', 'first', runSetFirstSubitemStatus));

  return router;
}