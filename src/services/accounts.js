import { log } from '../lib/log.js';

export async function cleanupAccount({ accountId, tokens }) {
  const id = String(accountId);
  const revoked = tokens ? await tokens.revokeAccount(id) : { revoked: false };
  const summary = { accountId: id, tokensRevoked: Boolean(revoked.revoked) };
  log('lifecycle', 'account cleaned up', summary);
  return summary;
}
