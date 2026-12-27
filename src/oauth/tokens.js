import { decodeJwtClaims } from '../lib/crypto.js';
import { withLock } from '../lib/lock.js';
import { log } from '../lib/log.js';

export class TokenUnavailableError extends Error {
  constructor(code, accountId, message) {
    super(message);
    this.name = 'TokenUnavailableError';
    this.code = code; // 'not_connected' | 'reauth_required' | 'refresh_failed'
    this.accountId = accountId == null ? null : String(accountId);
    this.status = code === 'refresh_failed' ? 502 : 401;
  }
}

const DEFAULT_SKEW_MS = 5 * 60 * 1000;

function expiryOf(token, fallbackSeconds, now) {
  const claims = decodeJwtClaims(token);
  if (claims?.exp) return Number(claims.exp) * 1000;
  if (fallbackSeconds) return now + Number(fallbackSeconds) * 1000;
  return null; // no expiry information: treat as non-expiring
}

function claimId(claims, keys) {
  for (const key of keys) {
    if (claims?.[key] != null && claims[key] !== '') return String(claims[key]);
  }
  return null;
}

export function createTokenService({ config, store, authClient, monday, now = Date.now }) {
  const skewMs = config.oauth?.refreshSkewMs ?? DEFAULT_SKEW_MS;
  const trace = (message, data) => log('oauth', message, data);

  async function identify(accessToken) {
    const claims = decodeJwtClaims(accessToken);
    let accountId = claimId(claims, ['actid', 'accountId', 'account_id']);
    let userId = claimId(claims, ['uid', 'userId', 'user_id']);
    if ((!accountId || !userId) && monday) {
      const data = await monday.query(accessToken, 'query { me { id account { id } } }');
      accountId = accountId || (data?.me?.account?.id != null ? String(data.me.account.id) : null);
      userId = userId || (data?.me?.id != null ? String(data.me.id) : null);
    }
    if (!accountId) throw new Error('Could not determine the monday account for this token');
    return { accountId, userId };
  }

  function recordFromGrant(grant, base = {}) {
    const issuedAt = now();
    return {
      ...base,
      accessToken: grant.access_token,
      refreshToken: grant.refresh_token || base.refreshToken || null,
      accessExpiresAt: expiryOf(grant.access_token, grant.expires_in, issuedAt),
      refreshExpiresAt: grant.refresh_token ? expiryOf(grant.refresh_token, null, issuedAt) : base.refreshExpiresAt ?? null,
      scope: grant.scope || base.scope || '',
      tokenType: grant.token_type || 'Bearer',
      status: 'active',
      lastError: null,
      updatedAt: new Date(issuedAt).toISOString(),
    };
  }

  function needsRefresh(record) {
    if (!record?.accessToken) return true;
    if (record.accessExpiresAt == null) return false;
    return record.accessExpiresAt - now() <= skewMs;
  }

  async function markReauth(record, reason) {
    await store.save({
      ...record,
      accessToken: null,
      refreshToken: null,
      status: 'reauth_required',
      lastError: reason,
      updatedAt: new Date(now()).toISOString(),
    });
  }

  function assertUsable(record, accountId) {
    if (!record || record.status === 'pending_authorization') {
      throw new TokenUnavailableError('not_connected', accountId, `Account ${accountId} has not connected the app.`);
    }
    if (record.status === 'reauth_required') {
      throw new TokenUnavailableError('reauth_required', accountId, `Account ${accountId} must authorize the app again.`);
    }
  }

  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

  function describe(record) {
    return {
      accountId: record.accountId,
      accountName: record.accountName ?? null,
      accountSlug: record.accountSlug ?? null,
      accountTier: record.accountTier ?? null,
      connected: record.status === 'active',
      status: record.status,
      userId: record.userId ?? null,
      scope: record.scope || '',
      hasAccessToken: record.hasAccessToken ?? Boolean(record.accessToken),
      hasRefreshToken: record.hasRefreshToken ?? Boolean(record.refreshToken),
      accessTokenExpired: record.accessExpiresAt ? record.accessExpiresAt <= now() : null,
      accessExpiresAt: iso(record.accessExpiresAt),
      refreshExpiresAt: iso(record.refreshExpiresAt),
      installedAt: record.installedAt ?? null,
      connectedAt: record.connectedAt ?? null,
      refreshedAt: record.refreshedAt ?? null,
      updatedAt: record.updatedAt ?? null,
      lastError: record.lastError ?? null,
      connectUrl: record.status === 'active' ? null : `${config.publicBaseUrl}/oauth/start`,
    };
  }

  async function refreshLocked(accountId, force) {
    return withLock(`oauth:${accountId}`, async () => {
      // Re-read inside the lock: another request may have refreshed already.
      const current = await store.get(accountId);
      assertUsable(current, accountId);
      if (!force && !needsRefresh(current)) return current.accessToken;

      if (!current.refreshToken) {
        if (current.accessToken && (current.accessExpiresAt == null || current.accessExpiresAt > now())) return current.accessToken;
        await markReauth(current, 'no_refresh_token');
        throw new TokenUnavailableError('reauth_required', accountId, `Account ${accountId} must authorize the app again.`);
      }

      let grant;
      try {
        trace('refreshing access token', { accountId, force });
        grant = await authClient.refresh(current.refreshToken);
      } catch (error) {
        if (error.code === 'invalid_grant') {
          trace('refresh token rejected; re-authorization required', { accountId });
          await markReauth(current, 'invalid_grant');
          throw new TokenUnavailableError('reauth_required', accountId, `Account ${accountId} must authorize the app again.`);
        }
        if (current.accessToken && current.accessExpiresAt != null && current.accessExpiresAt > now() && !force) {
          trace('refresh failed; using current token until it expires', { accountId, error: error.message });
          return current.accessToken;
        }
        throw new TokenUnavailableError('refresh_failed', accountId, `Could not refresh the token for account ${accountId}: ${error.message}`);
      }

      // Refresh tokens are single-use: persist the rotated pair before anything else uses it.
      const next = recordFromGrant(grant, current);
      next.refreshedAt = next.updatedAt;
      await store.save(next);
      trace('access token refreshed', { accountId, accessExpiresAt: next.accessExpiresAt && new Date(next.accessExpiresAt).toISOString() });
      return next.accessToken;
    });
  }

  return {
    // Called for monday's install webhook. Records the tenant without touching tokens, because the
    // webhook can arrive before or after the OAuth callback.
    async recordInstall({ accountId, userId = null, accountName = null, accountSlug = null, accountTier = null }) {
      const id = String(accountId);
      return withLock(`oauth:${id}`, async () => {
        const existing = await store.get(id);
        const at = new Date(now()).toISOString();
        const record = {
          ...existing,
          accountId: id,
          userId: existing?.userId ?? (userId == null ? null : String(userId)),
          accountName: accountName ?? existing?.accountName ?? null,
          accountSlug: accountSlug ?? existing?.accountSlug ?? null,
          accountTier: accountTier ?? existing?.accountTier ?? null,
          installedAt: existing?.installedAt || at,
          status: existing?.status || 'pending_authorization',
          updatedAt: at,
        };
        await store.save(record);
        trace('installation recorded', { accountId: id, status: record.status });
        return { status: record.status };
      });
    },

    async connectFromGrant(grant) {
      if (!grant?.access_token) throw new Error('monday did not return an access token');
      const identity = await identify(grant.access_token);
      const record = await withLock(`oauth:${identity.accountId}`, async () => {
        const existing = await store.get(identity.accountId);
        const at = new Date(now()).toISOString();
        const next = recordFromGrant(grant, {
          ...existing,
          accountId: identity.accountId,
          userId: identity.userId,
          refreshToken: null, // never carry a token over from an earlier authorization
          refreshExpiresAt: null,
          refreshedAt: null,
          scope: '',
          installedAt: existing?.installedAt || at,
          connectedAt: existing?.connectedAt || at,
        });
        await store.save(next);
        return next;
      });
      trace('account connected', { accountId: identity.accountId, userId: identity.userId, scope: record.scope });
      return { accountId: identity.accountId, userId: identity.userId, scope: record.scope };
    },

    async getAccessToken(accountId, { force = false } = {}) {
      if (accountId == null || accountId === '') {
        throw new TokenUnavailableError('not_connected', null, 'No monday account id was given.');
      }
      const record = await store.get(accountId);
      assertUsable(record, accountId);
      if (!force && !needsRefresh(record)) return record.accessToken;
      return refreshLocked(String(accountId), force);
    },

    async withAccountToken(accountId, fn) {
      const token = await this.getAccessToken(accountId);
      try {
        return await fn(token);
      } catch (error) {
        if (error?.status !== 401) throw error;
        trace('monday returned 401; refreshing once and retrying', { accountId });
        const fresh = await this.getAccessToken(accountId, { force: true });
        return fn(fresh);
      }
    },

    async revokeAccount(accountId) {
      const record = await store.get(accountId);
      if (!record) return { revoked: false };
      const results = [];
      for (const [token, hint] of [[record.refreshToken, 'refresh_token'], [record.accessToken, 'access_token']]) {
        if (!token) continue;
        try {
          await authClient.revoke(token, hint);
          results.push(hint);
        } catch (error) {
          trace('token revocation failed (continuing)', { accountId, hint, error: error.message });
        }
      }
      await store.delete(accountId);
      trace('account disconnected', { accountId, revoked: results });
      return { revoked: true, tokens: results };
    },

    async migrateLegacyToken(apiToken) {
      const grant = await authClient.migrateLegacyToken(apiToken);
      const connected = await this.connectFromGrant(grant);
      return { ...connected, alreadyMigrated: Boolean(grant.already_migrated) };
    },

    async status(accountId) {
      const record = await store.get(accountId);
      if (!record) return { connected: false };
      return describe(record);
    },

    async list() {
      return (await store.list()).map(describe);
    },
  };
}
