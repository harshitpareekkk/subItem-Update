// "Setup" board view: the page monday opens after a person clicks "Use app" in the marketplace and chooses a
// workspace and board (set it as the app's onboarding starting point).
//
// - If the account has not authorized the app yet, it opens the authorization screen (/oauth/start) in a new tab
//   straight away, with a button as a fallback, and returns to this board afterwards.
// - When the account is authorized, it shows that the app is ready and how to add the two automations.
//
// Routes (mount at /setup in src/app.js):
//   GET /setup          the page (loaded by monday in an iframe)
//   GET /setup/status   { connected, slug } for the account in the monday session token
//
// The session token is signed with the app's client secret (MONDAY_CLIENT_SECRET).
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { readInstalledAccount } from '../store/readInstalls.js';

const SDK_URL = 'https://cdn.jsdelivr.net/npm/monday-sdk-js@0.5/dist/main.js';

function sessionFrom(req) {
  const secret = process.env.MONDAY_CLIENT_SECRET;
  const header = req.get('authorization') || '';
  const token = header.replace(/^Bearer\s+/i, '');
  if (!secret || !token) return null;
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    const dat = payload.dat || payload;
    const accountId = dat.account_id ?? dat.accountId;
    if (!accountId) return null;
    return { accountId: String(accountId), slug: dat.slug || null };
  } catch {
    return null;
  }
}

function page(nonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Subitem Update setup</title>
<style nonce="${nonce}">
  body { font-family: Figtree, Roboto, system-ui, sans-serif; color: #323338; margin: 0; padding: 48px 32px; }
  .card { max-width: 560px; margin: 0 auto; }
  h1 { font-size: 24px; margin: 0 0 8px; }
  p { color: #676879; line-height: 1.5; }
  button { background: #0073ea; color: #fff; border: 0; border-radius: 4px; padding: 10px 20px; font-size: 15px; cursor: pointer; }
  button:hover { background: #0060b9; }
  ol { color: #676879; line-height: 1.8; padding-left: 20px; }
  .hidden { display: none; }
  .ok { color: #00854d; }
</style>
</head>
<body>
<div class="card">
  <div id="loading"><p>Checking your setup…</p></div>
  <div id="authorize" class="hidden">
    <h1>Authorize Subitem Update</h1>
    <p>One last step: allow Subitem Update to update subitems on your boards. A new tab opens for this. If it didn't, use the button below.</p>
    <button id="authorizeButton" type="button">Authorize</button>
    <p id="waiting" class="hidden">Waiting for authorization… this page updates by itself.</p>
  </div>
  <div id="ready" class="hidden">
    <h1 class="ok">Subitem Update is ready</h1>
    <p>Add an automation to this board:</p>
    <ol>
      <li>Click <b>Automate</b> at the top of the board.</li>
      <li>Search for <b>next subitem</b> or <b>first subitem</b>.</li>
      <li>Choose a Subitem Update template, pick the status labels, and click <b>Create automation</b>.</li>
    </ol>
  </div>
  <div id="error" class="hidden"><p>Could not check the setup. Reload this view, or open <span id="startLink"></span> to authorize.</p></div>
</div>
<script src="${SDK_URL}"></script>
<script nonce="${nonce}">
(function () {
  var monday = window.mondaySdk ? window.mondaySdk() : null;
  var startUrl = location.origin + '/oauth/start?close=1';
  var show = function (id) {
    ['loading', 'authorize', 'ready', 'error'].forEach(function (name) {
      document.getElementById(name).classList.toggle('hidden', name !== id);
    });
  };
  var authorizeUrl = startUrl;
  var opened = false;
  var token = null;

  function openAuthorize() {
    opened = true;
    document.getElementById('waiting').classList.remove('hidden');
    if (monday) monday.execute('openLinkInTab', { url: authorizeUrl });
    else window.open(authorizeUrl, '_blank', 'noopener');
  }

  function check() {
    return fetch('/setup/status', { headers: { Authorization: token } })
      .then(function (response) { if (!response.ok) throw new Error('status ' + response.status); return response.json(); });
  }

  function poll(remaining) {
    if (remaining <= 0) return;
    setTimeout(function () {
      check().then(function (status) {
        if (status.connected) show('ready'); else poll(remaining - 1);
      }).catch(function () { poll(remaining - 1); });
    }, 3000);
  }

  document.getElementById('authorizeButton').addEventListener('click', openAuthorize);
  document.getElementById('startLink').textContent = startUrl;

  if (!monday) { show('error'); return; }
  Promise.all([monday.get('sessionToken'), monday.get('context')]).then(function (results) {
    token = results[0].data;
    var context = results[1].data || {};
    return check().then(function (status) {
      if (status.connected) { show('ready'); return; }
      if (status.slug && context.boardId) {
        authorizeUrl = startUrl + '&returnTo=' + encodeURIComponent('https://' + status.slug + '.monday.com/boards/' + context.boardId);
      }
      show('authorize');
      if (!opened) openAuthorize();
      poll(40);
    });
  }).catch(function () { show('error'); });
})();
</script>
</body>
</html>`;
}

export function createSetupRouter() {
  const router = Router();

  router.get('/', (req, res) => {
    const nonce = randomBytes(16).toString('base64');
    // This page runs inside monday's iframe, so it needs its own framing and script rules.
    res.removeHeader('X-Frame-Options');
    res.set('Content-Security-Policy', [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' https://cdn.jsdelivr.net`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "img-src 'self' data:",
      'frame-ancestors https://*.monday.com https://monday.com',
    ].join('; '));
    res.set('Cache-Control', 'no-store');
    res.type('html').send(page(nonce));
  });

  router.get('/status', async (req, res) => {
    const session = sessionFrom(req);
    if (!session) return res.status(401).json({ error: 'Invalid session token' });
    let record = null;
    try {
      record = await readInstalledAccount(session.accountId);
    } catch {
      // Storage unavailable: report not connected so the page offers authorization.
    }
    res.set('Cache-Control', 'no-store');
    return res.json({
      connected: record?.status === 'active',
      slug: session.slug || record?.accountSlug || null,
    });
  });

  return router;
}