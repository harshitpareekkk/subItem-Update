import { Router } from 'express';
import { createPkcePair, deriveKey, randomToken, safeEqual, seal, unseal } from '../lib/crypto.js';
import { log, logError, newRunId } from '../lib/log.js';

const COOKIE = 'sa_oauth_nonce';
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
const STATE_TTL_MS = 10 * 60 * 1000; // monday authorization codes also live 10 minutes

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return null; // malformed cookie: treated as missing
    }
  }
  return null;
}

function page(res, status, title, message) {
  res
    .status(status)
    .set('Cache-Control', 'no-store')
    .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
    .type('html')
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#3A3F4B;line-height:1.5}
h1{font-size:1.4rem}p{color:#555}</style></head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`);
}

// Stateless, multi-instance-safe OAuth state:
// state = AES-GCM sealed { PKCE verifier, nonce, expiry }; the nonce is also set in an HttpOnly cookie,
// so a callback is accepted only in the browser that started the flow (CSRF protection).
export function createOAuthRouter({ config, authClient, tokens }) {
  const router = Router();
  const stateKey = deriveKey(config.encryptionKey, 'oauth-state');
  const secureCookie = config.oauth.redirectUri.startsWith('https://');
  const cookieOptions = { httpOnly: true, secure: secureCookie, sameSite: 'lax', path: '/oauth' };

  router.get('/start', (req, res) => {
    const { codeVerifier, codeChallenge } = createPkcePair();
    const nonce = randomToken(16);
    const state = seal(stateKey, JSON.stringify({ v: codeVerifier, n: nonce, e: Date.now() + STATE_TTL_MS }));
    res.cookie(COOKIE, nonce, { ...cookieOptions, maxAge: STATE_TTL_MS });
    res.set('Cache-Control', 'no-store');
    log('oauth', 'authorization started; redirecting to monday');
    res.redirect(302, authClient.authorizeUrl({ state, codeChallenge }));
  });

  router.get('/callback', async (req, res) => {
    const runId = newRunId('oauth');
    const { code, state, error, error_description: errorDescription } = req.query;
    const cookieNonce = readCookie(req, COOKIE);
    res.clearCookie(COOKIE, cookieOptions);

    if (error) {
      log(runId, 'authorization was not granted', { error: String(error) });
      page(res, 400, 'Connection cancelled', `monday did not authorize the app (${error}${errorDescription ? `: ${errorDescription}` : ''}). You can close this tab and try again.`);
      return;
    }
    if (!code || !state) {
      page(res, 400, 'Invalid request', 'The authorization response is missing its code or state. Start again from the connect link.');
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(unseal(stateKey, String(state)));
    } catch {
      log(runId, 'rejected callback: state could not be verified');
      page(res, 400, 'Invalid request', 'The authorization state could not be verified. Start again from the connect link.');
      return;
    }
    if (!parsed?.e || parsed.e < Date.now()) {
      page(res, 400, 'Link expired', 'The authorization took longer than 10 minutes. Start again from the connect link.');
      return;
    }
    if (!cookieNonce || !safeEqual(cookieNonce, parsed.n)) {
      log(runId, 'rejected callback: state was issued to a different browser');
      page(res, 400, 'Invalid request', 'This authorization was started in a different browser or the cookie was blocked. Start again from the connect link in this browser.');
      return;
    }

    try {
      const grant = await authClient.exchangeCode({ code: String(code), codeVerifier: parsed.v });
      const connected = await tokens.connectFromGrant(grant);
      log(runId, 'authorization completed', { accountId: connected.accountId, scope: connected.scope });
      if (config.oauth.successRedirect) {
        res.redirect(302, config.oauth.successRedirect);
        return;
      }
      page(res, 200, 'Connected', `The app is connected to monday account ${connected.accountId}. You can close this tab.`);
    } catch (exchangeError) {
      logError(runId, 'authorization code exchange failed', exchangeError);
      const status = exchangeError.transient ? 502 : 400;
      page(res, status, 'Connection failed', `monday rejected the authorization (${exchangeError.code || 'error'}). Start again from the connect link. If it keeps failing, check that the new OAuth flow is enabled for this app version and that the redirect URL matches.`);
    }
  });

  return router;
}
