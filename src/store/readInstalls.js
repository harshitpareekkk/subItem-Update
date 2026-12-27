import { SecureStorage } from '@mondaycom/apps-sdk';
import { INDEX_KEY, RECORD_PREFIX } from './mondayTokenStore.js';

const recordKey = (accountId) => `${RECORD_PREFIX}${accountId}`;

let storage;
function getStorage() {
  if (!storage) storage = new SecureStorage();
  return storage;
}

function stripTokens(record) {
  const { accessToken, refreshToken, ...data } = record;
  return { ...data, hasAccessToken: Boolean(accessToken), hasRefreshToken: Boolean(refreshToken) };
}

export async function readInstalledAccounts() {
  const index = await getStorage().get(INDEX_KEY);
  const accountIds = Array.isArray(index?.accountIds) ? index.accountIds.map(String) : [];
  const accounts = [];
  for (const accountId of accountIds) {
    const record = await getStorage().get(recordKey(accountId));
    if (record?.accountId) accounts.push(stripTokens(record));
  }
  return accounts;
}

export async function readInstalledAccount(accountId) {
  const record = await getStorage().get(recordKey(String(accountId)));
  return record?.accountId ? stripTokens(record) : null;
}
