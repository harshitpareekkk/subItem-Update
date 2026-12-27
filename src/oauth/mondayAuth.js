export class OAuthError extends Error {
  constructor(message, { code = 'oauth_error', status = 0, transient = false } = {}) {
    super(message);
    this.name = 'OAuthError';
    this.code = code;
    this.status = status;
    this.transient = transient;
  }
}

export function createMondayAuthClient(config, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const base = (config.oauth.authBaseUrl || 'https://auth.monday.com').replace(/\/$/, '');

  async function post(path, body) {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new OAuthError(`Could not reach monday auth server: ${error.message}`, {
        code: 'network_error',
        transient: true,
      });
    }

    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: 'invalid_response', error_description: text.slice(0, 200) };
      }
    }
    if (!response.ok) {
      const code = data.error || `http_${response.status}`;
      const description = data.error_description || data.message || `monday auth server returned ${response.status}`;
      throw new OAuthError(`${code}: ${description}`, {
        code,
        status: response.status,
        transient: response.status >= 500 || response.status === 429,
      });
    }
    return data;
  }

  const credentials = () => ({
    client_id: config.oauth.clientId,
    client_secret: config.oauth.clientSecret,
  });

  return {
    authorizeUrl({ state, codeChallenge }) {
      const url = new URL(`${base}/oauth2/authorize`);
      url.searchParams.set('client_id', config.oauth.clientId);
      url.searchParams.set('redirect_uri', config.oauth.redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      if (config.oauth.scopes) url.searchParams.set('scope', config.oauth.scopes);
      if (config.oauth.appVersionId) url.searchParams.set('app_version_id', config.oauth.appVersionId);
      if (config.oauth.forceInstall) url.searchParams.set('force_install_if_needed', 'true');
      return url.toString();
    },

    exchangeCode({ code, codeVerifier }) {
      return post('/oauth_ms/oauth/token', {
        grant_type: 'authorization_code',
        ...credentials(),
        code,
        redirect_uri: config.oauth.redirectUri,
        code_verifier: codeVerifier,
      });
    },

    refresh(refreshToken) {
      return post('/oauth_ms/oauth/token', {
        grant_type: 'refresh_token',
        ...credentials(),
        refresh_token: refreshToken,
      });
    },

    revoke(token, tokenTypeHint) {
      return post('/oauth_ms/oauth/revoke', {
        token,
        ...credentials(),
        token_type_hint: tokenTypeHint,
      });
    },

    migrateLegacyToken(apiToken) {
      return post('/oauth_ms/oauth/migrate', { api_token: apiToken, ...credentials() });
    },
  };
}
