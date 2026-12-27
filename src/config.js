import dotenv from 'dotenv';
import { parseEncryptionKey } from './lib/crypto.js';

dotenv.config();

export function loadConfig(env = process.env) {
  const publicBaseUrl = (env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return {
    env: env.NODE_ENV || 'development',
    port: Number(env.PORT || 3000),
    appId: env.MONDAY_APP_ID || '',
    signingSecret: env.MONDAY_SIGNING_SECRET || '',
    extraSigningSecrets: (env.MONDAY_EXTRA_SIGNING_SECRETS || '').split(',').map((secret) => secret.trim()).filter(Boolean),
    publicBaseUrl,
    apiVersion: env.MONDAY_API_VERSION || '2025-10',
    allowInsecureJwt: env.ALLOW_INSECURE_JWT === 'true',
    allowMissingAuth: env.ALLOW_MISSING_AUTH === 'true',
    apiToken: env.MONDAY_API_TOKEN || '',
    logPayloads: env.LOG_PAYLOADS === 'true',
    logLevel: (env.LOG_LEVEL || (env.NODE_ENV === 'production' ? 'info' : 'debug')).toLowerCase(),
    trustProxy: env.TRUST_PROXY === 'false' ? false : (env.TRUST_PROXY || 'loopback, linklocal, uniquelocal'),
    adminApiKey: env.ADMIN_API_KEY || '',
    encryptionKey: parseEncryptionKey(env.TOKEN_ENCRYPTION_KEY),
    oauth: {
      clientId: env.MONDAY_CLIENT_ID || '',
      clientSecret: env.MONDAY_CLIENT_SECRET || '',
      redirectUri: env.OAUTH_REDIRECT_URI || (publicBaseUrl ? `${publicBaseUrl}/oauth/callback` : ''),
      scopes: (env.OAUTH_SCOPES || '').trim(),
      appVersionId: (env.MONDAY_APP_VERSION_ID || '').trim(),
      authBaseUrl: (env.MONDAY_AUTH_BASE_URL || 'https://auth.monday.com').replace(/\/$/, ''),
      successRedirect: env.OAUTH_SUCCESS_REDIRECT || '',
      forceInstall: env.OAUTH_FORCE_INSTALL !== 'false',
      refreshSkewMs: Number(env.OAUTH_REFRESH_SKEW_SECONDS || 300) * 1000,
    },
  };
}

export function oauthEnabled(config) {
  return Boolean(config.oauth?.clientId && config.oauth?.clientSecret && config.encryptionKey && config.oauth?.redirectUri);
}

export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  const production = config.env === 'production';
  const flag = (message) => (production ? errors : warnings).push(message);

  if (!config.signingSecret) flag('MONDAY_SIGNING_SECRET is not set; monday requests cannot be verified.');
  if (!config.appId) warnings.push('MONDAY_APP_ID is not set (used only for reference and logs).');
  if (!config.publicBaseUrl) flag('PUBLIC_BASE_URL is not set.');
  else if (!config.publicBaseUrl.startsWith('https://')) flag('PUBLIC_BASE_URL must be https; monday rejects plain HTTP.');
  if (config.allowInsecureJwt) flag('ALLOW_INSECURE_JWT=true skips signature checks. Never use it in production.');
  if (config.allowMissingAuth) flag('ALLOW_MISSING_AUTH=true accepts unauthenticated requests. Never use it in production.');

  const oauth = config.oauth || {};
  const anyOauth = oauth.clientId || oauth.clientSecret;
  if (anyOauth) {
    if (!oauth.clientId) errors.push('MONDAY_CLIENT_ID is required when MONDAY_CLIENT_SECRET is set.');
    if (!oauth.clientSecret) errors.push('MONDAY_CLIENT_SECRET is required when MONDAY_CLIENT_ID is set.');
    if (!config.encryptionKey) errors.push('TOKEN_ENCRYPTION_KEY is required to store OAuth tokens.');
    if (!oauth.redirectUri) errors.push('OAUTH_REDIRECT_URI (or PUBLIC_BASE_URL) is required for OAuth.');
    else if (production && !oauth.redirectUri.startsWith('https://')) errors.push('OAUTH_REDIRECT_URI must be https in production.');
  } else {
    warnings.push('OAuth is not configured (MONDAY_CLIENT_ID / MONDAY_CLIENT_SECRET). Automations still work with monday short-lived tokens.');
  }
  if (!['error', 'warn', 'info', 'debug'].includes(config.logLevel)) errors.push('LOG_LEVEL must be error, warn, info or debug.');
  if (production && config.logLevel === 'debug') warnings.push('LOG_LEVEL=debug logs board content (item names, statuses). Use info in production.');
  if (production && config.logPayloads) warnings.push('LOG_PAYLOADS=true logs full monday API responses. Turn it off in production.');
  if (config.adminApiKey && config.adminApiKey.length < 24) flag('ADMIN_API_KEY should be at least 24 characters.');
  return { errors, warnings };
}
