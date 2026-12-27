import express from 'express';
import { createAuthenticator } from './http/auth.js';
import { errorHandler, HttpError } from './http/errors.js';
import { setLogLevel } from './lib/log.js';
import { rateLimit } from './http/rateLimit.js';
import { createActionRouter } from './routes/actions.js';
import { createAdminRouter } from './routes/admin.js';
import { createFieldRouter } from './routes/fields.js';
import { createLifecycleRouter } from './routes/lifecycle.js';
import { createOAuthRouter } from './routes/oauth.js';

// tokens / authClient are optional: without them the app runs on monday short-lived tokens only.
export function createApp({ config, monday, tokens = null, authClient = null }) {
  if (config.logLevel) setLogLevel(config.logLevel);
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  const auth = createAuthenticator({ config, tokens });
  const oauthReady = Boolean(tokens && authClient && config.encryptionKey);

  app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, service: 'subitem-automations', oauth: oauthReady });
  });

  app.use('/fields', createFieldRouter({ config, monday, auth }));
  app.use('/actions', createActionRouter({ config, monday, auth }));
  app.use('/lifecycle', rateLimit({ name: 'lifecycle', max: 120 }), createLifecycleRouter({ config, tokens }));

  if (oauthReady) app.use('/oauth', rateLimit({ name: 'oauth', max: 30 }), createOAuthRouter({ config, authClient, tokens }));
  if (oauthReady && config.adminApiKey) app.use('/admin', rateLimit({ name: 'admin', max: 60 }), createAdminRouter({ config, tokens }));

  app.use((req, res, next) => next(new HttpError(404, 'Not found')));
  app.use(errorHandler);
  return app;
}
