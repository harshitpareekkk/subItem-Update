import { EnvironmentVariablesManager, SecretsManager } from '@mondaycom/apps-sdk';

// On monday code (K_SERVICE is set), environment variables (mapps code:env) and secrets
// (mapps code:secret) are delivered through the apps SDK. Copy them into process.env before
// the config is read. Locally, .env (dotenv) is used instead and this is a no-op.
export function loadMondayCodeEnvironment(env = process.env) {
  if (!env.K_SERVICE) return { source: 'local' };
  new EnvironmentVariablesManager({ updateProcessEnv: true });
  const secrets = new SecretsManager();
  const keys = secrets.getKeys() || [];
  for (const key of keys) {
    const value = secrets.get(key);
    if (value != null && env[key] == null) env[key] = String(value);
  }
  return { source: 'monday-code', secrets: keys.length };
}
