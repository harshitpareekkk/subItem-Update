import { seal, unseal } from '../lib/crypto.js';

// Tenant (monday account) records hold OAuth tokens plus metadata, keyed by accountId.
// Token fields are additionally sealed with AES-256-GCM (TOKEN_ENCRYPTION_KEY) before they reach
// any storage backend, so a backend or a local development mock never holds plain tokens.
const SECRET_FIELDS = ['accessToken', 'refreshToken'];

export function encryptRecord(key, record) {
  const stored = { ...record };
  for (const field of SECRET_FIELDS) {
    if (stored[field]) stored[field] = seal(key, stored[field]);
  }
  return stored;
}

export function decryptRecord(key, stored) {
  const record = { ...stored };
  for (const field of SECRET_FIELDS) {
    if (record[field]) record[field] = unseal(key, record[field]);
  }
  return record;
}

export function withoutSecrets({ accessToken, refreshToken, ...meta }) {
  return { ...meta, hasAccessToken: Boolean(accessToken), hasRefreshToken: Boolean(refreshToken) };
}

// In-memory store for tests only.
export function createMemoryTokenStore() {
  const records = new Map();
  return {
    async get(accountId) {
      const record = records.get(String(accountId));
      return record ? { ...record } : null;
    },
    async save(record) {
      records.set(String(record.accountId), { ...record });
    },
    async delete(accountId) {
      records.delete(String(accountId));
    },
    async list() {
      return [...records.values()].map(withoutSecrets);
    },
  };
}
