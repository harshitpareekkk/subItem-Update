import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { log, logError, newRunId } from '../lib/log.js';
import { cleanupAccount } from '../services/accounts.js';

// monday signs app lifecycle webhooks with the app's Client Secret; feature-level lifecycle
// webhooks use the Signing Secret. Both are accepted; anything else is rejected.
function verify(req, config) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  for (const secret of [config.oauth?.clientSecret, config.signingSecret]) {
    if (!secret) continue;
    try {
      return jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch {
      // try the next secret
    }
  }
  return null;
}

export function createLifecycleRouter({ config, tokens }) {
  const router = Router();

  router.post('/monday', async (req, res) => {
    const runId = newRunId('lifecycle');
    const claims = verify(req, config);
    if (!claims) {
      log(runId, 'rejected lifecycle webhook: invalid or missing signature');
      res.status(401).json({ error: 'Invalid authorization' });
      return;
    }
    const body = req.body || {};
    const type = String(body.type || '');
    const accountId = body.data?.account_id ?? body.accountId ?? claims.accountId ?? null;
    log(runId, `lifecycle event: ${type}`, { accountId, appId: body.data?.app_id ?? null });

    if (type === 'uninstall' && accountId != null) {
      try {
        const summary = await cleanupAccount({ accountId, tokens });
        res.status(200).json({ ok: true, ...summary });
      } catch (error) {
        logError(runId, 'uninstall cleanup failed', error);
        res.status(500).json({ error: 'Cleanup failed' });
      }
      return;
    }
    if (type === 'install' && accountId != null && tokens) {
      try {
        // The webhook also carries the installer's name and email; those are deliberately not stored.
        const { status } = await tokens.recordInstall({
          accountId,
          userId: body.data?.user_id,
          accountName: body.data?.account_name,
          accountSlug: body.data?.account_slug,
          accountTier: body.data?.account_tier,
        });
        res.status(200).json({ ok: true, status });
      } catch (error) {
        logError(runId, 'recording the installation failed', error);
        res.status(500).json({ error: 'Could not record the installation' });
      }
      return;
    }
    res.status(200).json({ ok: true, ignored: type !== 'install' });
  });

  return router;
}
