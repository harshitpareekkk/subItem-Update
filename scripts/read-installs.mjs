// Prints the installed accounts saved in monday storage.
//   node scripts/read-installs.mjs             all accounts
//   node scripts/read-installs.mjs 38139324    one account
import { readInstalledAccount, readInstalledAccounts } from '../src/store/readInstalls.js';

const accountId = process.argv[2];

try {
  const result = accountId ? await readInstalledAccount(accountId) : await readInstalledAccounts();
  if (accountId && !result) {
    console.log(`Account ${accountId} is not in storage (not installed, or removed on uninstall).`);
  } else {
    console.log(JSON.stringify(result, null, 2));
    if (!accountId) console.log(`${result.length} installed account(s).`);
  }
} catch (error) {
  console.error('Could not read monday storage:', error.message);
  process.exitCode = 1;
}
