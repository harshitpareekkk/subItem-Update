import { HttpError } from './errors.js';
import { readSession } from './jwt.js';
import { TokenUnavailableError } from '../oauth/tokens.js';

// Resolves the monday API token for a request from monday.
// 1. monday's short-lived token from the verified JWT (preferred: per tenant, per request, 5-minute life).
// 2. The tenant's stored OAuth token, keyed by the JWT's accountId (fallback).
export function createAuthenticator({ config, tokens = null }) {
  return async function authenticate(req) {
    const session = readSession(req, config);
    if (session.shortLivedToken) {
      return { session, token: session.shortLivedToken, source: 'short_lived_token' };
    }
    if (tokens && session.accountId) {
      try {
        const token = await tokens.getAccessToken(session.accountId);
        return { session, token, source: 'oauth' };
      } catch (error) {
        if (error instanceof TokenUnavailableError) {
          throw new HttpError(401, `${error.message} Open ${config.publicBaseUrl}/oauth/start to connect.`);
        }
        throw error;
      }
    }
    throw new HttpError(401, 'monday did not include a short-lived API token');
  };
}
