import { readInstalledAccount } from '../store/readInstalls.js';

const COOKIE = 'sa_oauth_return';
const CLOSE_COOKIE = 'sa_oauth_close'; // set by /oauth/start?close=1 (the setup page): close the tab when done
const MAX_AGE_SECONDS = 15 * 60;
const REDIRECT_DELAY_MS = 2000;
const FALLBACK_URL = 'https://auth.monday.com/';

function isMondayUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'monday.com' || url.hostname.endsWith('.monday.com'));
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function accountHome(html) {
  const match = /monday account (\d+)/.exec(html);
  if (!match) return null;
  try {
    const account = await readInstalledAccount(match[1]);
    return account?.accountSlug ? `https://${account.accountSlug}.monday.com/` : null;
  } catch {
    return null;
  }
}

function redirectSnippet(target, closeTab) {
  const safe = escapeHtml(target);
  const json = JSON.stringify(target).replace(/</g, '\\u003c');
  // closeTab: the tab was opened by the setup page, which is still open on the board and updates itself,
  // so just close this tab. If the browser refuses to close it, fall back to opening the board here.
  const message = closeTab ? 'You can return to monday. This tab closes by itself…' : 'Taking you back to monday…';
  return `
<meta http-equiv="refresh" content="${Math.round(REDIRECT_DELAY_MS / 1000) + (closeTab ? 1 : 0)};url=${safe}">
<p style="font-family:system-ui,sans-serif;color:#676879">${message} <a href="${safe}">Continue now</a></p>
<script>
  setTimeout(function () {
    var closeTab = ${closeTab ? 'true' : 'false'};
    if (closeTab || (window.opener && !window.opener.closed)) {
      if (!closeTab) { try { window.opener.location.href = ${json}; } catch (e) {} }
      window.close();
      setTimeout(function () { window.location.replace(${json}); }, 400);
      return;
    }
    window.location.replace(${json});
  }, ${REDIRECT_DELAY_MS});
</script>`;
}

export function oauthReturn() {
  return (req, res, next) => {
    if (req.method !== 'GET') return next();

    if (req.path === '/start') {
      const returnTo = typeof req.query.returnTo === 'string' ? req.query.returnTo : '';
      if (returnTo && isMondayUrl(returnTo)) {
        res.cookie(COOKIE, returnTo, {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          maxAge: MAX_AGE_SECONDS * 1000,
          path: '/oauth',
        });
      }
      // Only add cookies when asked: a plain /oauth/start must answer exactly as before.
      if (req.query.close === '1') {
        res.cookie(CLOSE_COOKIE, '1', { httpOnly: true, secure: true, sameSite: 'lax', maxAge: MAX_AGE_SECONDS * 1000, path: '/oauth' });
      }
      return next();
    }

    if (req.path === '/callback') {
      const remembered = readCookie(req, COOKIE);
      const closeTab = readCookie(req, CLOSE_COOKIE) === '1';
      const send = res.send.bind(res);
      res.send = (body) => {
        const html = typeof body === 'string' ? body : null;
        const connected = html && res.statusCode === 200 && /Connected/.test(html);
        if (!connected) return send(body);

        res.clearCookie(COOKIE, { path: '/oauth' });
        res.clearCookie(CLOSE_COOKIE, { path: '/oauth' });
        Promise.resolve(remembered && isMondayUrl(remembered) ? remembered : accountHome(html))
          .then((target) => {
            const snippet = redirectSnippet(target || FALLBACK_URL, closeTab);
            send(html.includes('</body>') ? html.replace('</body>', `${snippet}</body>`) : html + snippet);
          })
          .catch(() => send(body));
        return res;
      };
      return next();
    }

    return next();
  };
}