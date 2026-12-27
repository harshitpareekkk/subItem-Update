import jwt from 'jsonwebtoken';
import { HttpError } from './errors.js';

function verifyWithAnySecret(token, config) {
  let lastError;
  for (const secret of [config.signingSecret, ...(config.extraSigningSecrets || [])]) {
    if (!secret) continue;
    try {
      return jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export function readSession(req, config) {
  const header = req.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    if (config.allowMissingAuth) {
      return {
        accountId: 'dev',
        userId: 'dev',
        shortLivedToken: config.apiToken || 'dev-token',
      };
    }
    throw new HttpError(401, 'Missing Authorization header');
  }
  if (!config.allowInsecureJwt && !config.signingSecret) {
    throw new HttpError(500, 'MONDAY_SIGNING_SECRET is not set');
  }

  try {
    const decoded = config.allowInsecureJwt
      ? jwt.decode(token)
      : verifyWithAnySecret(token, config);
    if (!decoded || typeof decoded !== 'object') {
      throw new HttpError(401, 'Invalid authorization token');
    }
    return {
      accountId: decoded.accountId == null ? null : String(decoded.accountId),
      userId: decoded.userId == null ? null : String(decoded.userId),
      // Never fall back to a personal API token for a real tenant request: that would read
      // the developer's account on behalf of another tenant. Local insecure mode only.
      shortLivedToken: decoded.shortLivedToken || (config.allowInsecureJwt ? config.apiToken : null) || null,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(401, 'Invalid authorization token');
  }
}

export function requireToken(session) {
  if (!session?.shortLivedToken) {
    throw new HttpError(401, 'monday did not include a short-lived API token');
  }
  return session.shortLivedToken;
}
