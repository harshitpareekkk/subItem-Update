import { SecureStorage } from '@mondaycom/apps-sdk';
import { withLock } from '../lib/lock.js';
import { log } from '../lib/log.js';
import { decryptRecord, encryptRecord, withoutSecrets } from './tokenStore.js';

// Tenant records in monday SecureStorage (@mondaycom/apps-sdk).
//
// Layout (one app-wide namespace, isolated per app by monday):
//   tenant:<accountId>   -> one tenant record (tokens sealed with TOKEN_ENCRYPTION_KEY)
//   tenants:index        -> { accountIds: [...] }  (SecureStorage cannot list keys)
//
// On monday code the SDK uses the real SecureStorage service. Locally it uses the SDK's encrypted
// mock file (local-secure-storage.db.json) for development; that file is git-ignored.
// Limits: 7 requests/second per app, 1 write/second per key. Writes retry with backoff.

export const RECORD_PREFIX = 'tenant:';
export const INDEX_KEY = 'tenants:index';
const recordKey = (accountId) => `${RECORD_PREFIX}${accountId}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(operation, label, { attempts = 4, baseDelayMs = 1100 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      log('storage', `${label} failed (attempt ${attempt}); retrying`, { error: error.message });
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

export function createMondayTokenStore(key, { secureStorage = new SecureStorage(), retry = {} } = {}) {
  if (!key) throw new Error('A token encryption key is required for the monday token store');

  const get = (storageKey) => withRetry(() => secureStorage.get(storageKey), `get ${storageKey}`, retry);
  const set = (storageKey, value) => withRetry(() => secureStorage.set(storageKey, value), `set ${storageKey}`, retry);
  const remove = (storageKey) => withRetry(() => secureStorage.delete(storageKey), `delete ${storageKey}`, retry);

  async function readIndex() {
    const index = await get(INDEX_KEY);
    return Array.isArray(index?.accountIds) ? index.accountIds.map(String) : [];
  }

  function updateIndex(change) {
    return withLock(INDEX_KEY, async () => {
      const current = await readIndex();
      const next = change(current);
      if (next.length === current.length && next.every((id, i) => id === current[i])) return;
      await set(INDEX_KEY, { accountIds: next, updatedAt: new Date().toISOString() });
    });
  }

  return {
    async get(accountId) {
      const stored = await get(recordKey(accountId));
      if (!stored || !stored.accountId) return null;
      return decryptRecord(key, stored);
    },

    async save(record) {
      const accountId = String(record.accountId);
      await set(recordKey(accountId), encryptRecord(key, { ...record, accountId }));
      await updateIndex((ids) => (ids.includes(accountId) ? ids : [...ids, accountId]));
    },

    async delete(accountId) {
      const id = String(accountId);
      await remove(recordKey(id));
      await updateIndex((ids) => ids.filter((entry) => entry !== id));
    },

    async list() {
      const ids = await readIndex();
      const records = [];
      for (const id of ids) {
        const stored = await get(recordKey(id));
        if (stored?.accountId) records.push(withoutSecrets(stored));
      }
      return records;
    },
  };
}
