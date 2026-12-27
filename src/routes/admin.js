import { Router } from 'express';
import { HttpError } from '../http/errors.js';
import { safeEqual } from '../lib/crypto.js';
import { cleanupAccount } from '../services/accounts.js';
import { TokenUnavailableError } from '../oauth/tokens.js';

// Operator endpoints. Enabled only when ADMIN_API_KEY is set. Never returns token values.
export function createAdminRouter({ config, tokens }) {
  const router = Router();

  router.use((req, res, next) => {
    const provided = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || req.get('x-admin-key') || '';
    if (!config.adminApiKey || !provided || !safeEqual(provided, config.adminApiKey)) {
      next(new HttpError(401, 'Invalid admin key'));
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  });

  const wrap = (fn) => async (req, res, next) => {
    try {
      res.status(200).json(await fn(req));
    } catch (error) {
      if (error instanceof TokenUnavailableError) {
        next(new HttpError(error.status, error.message));
        return;
      }
      next(error);
    }
  };

  router.get('/oauth/accounts', wrap(async () => ({ accounts: await tokens.list() })));
  router.get('/oauth/accounts/:accountId', wrap((req) => tokens.status(req.params.accountId)));
  router.post('/oauth/accounts/:accountId/refresh', wrap(async (req) => {
    await tokens.getAccessToken(req.params.accountId, { force: true });
    return tokens.status(req.params.accountId);
  }));
  router.post('/oauth/accounts/:accountId/revoke', wrap((req) => tokens.revokeAccount(req.params.accountId)));
  router.post('/accounts/:accountId/cleanup', wrap((req) => cleanupAccount({
    accountId: req.params.accountId, tokens,
  })));
  router.post('/oauth/migrate', wrap(async (req) => {
    const apiToken = req.body?.apiToken;
    if (!apiToken || typeof apiToken !== 'string') throw new HttpError(400, 'Send { "apiToken": "..." }');
    return tokens.migrateLegacyToken(apiToken);
  }));

  return router;
}
