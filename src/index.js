import { loadMondayCodeEnvironment } from './runtimeEnv.js';
import { createApp } from './app.js';
import { loadConfig, oauthEnabled, validateConfig } from './config.js';
import { deriveKey } from './lib/crypto.js';
import { createMondayClient } from './monday/client.js';
import { createMondayAuthClient } from './oauth/mondayAuth.js';
import { createTokenService } from './oauth/tokens.js';
import { createMondayTokenStore } from './store/mondayTokenStore.js';

const runtime = loadMondayCodeEnvironment();
const config = loadConfig();
const { errors, warnings } = validateConfig(config);
for (const warning of warnings) console.warn(`config warning: ${warning}`);
for (const error of errors) console.error(`config error: ${error}`);
if (errors.length && config.env === 'production') {
  console.error('Refusing to start in production with configuration errors.');
  process.exit(1);
}

const monday = createMondayClient(config);

let tokens = null;
let authClient = null;
if (oauthEnabled(config)) {
  authClient = createMondayAuthClient(config);
  const tokenStore = createMondayTokenStore(deriveKey(config.encryptionKey, 'token-store'));
  tokens = createTokenService({ config, store: tokenStore, authClient, monday });
}

const app = createApp({ config, monday, tokens, authClient });
const server = app.listen(config.port, () => {
  console.log(`subitem-automations listening on ${config.port} (env=${config.env}, runtime=${runtime.source}, oauth=${Boolean(tokens)}, storage=monday-secure-storage, log=${config.logLevel})`);
  if (tokens) console.log(`connect a monday account: ${config.publicBaseUrl}/oauth/start`);
});
server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${config.port} is already in use. Stop the other process or change PORT.`
    : `Server failed: ${error.message}`);
  process.exit(1);
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received; closing server`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => console.error('unhandled rejection', reason));
