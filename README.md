# subitem Automation (monday.com app)

Two monday automation templates, served by this Node.js backend:

1. **When subitem status changes from X to Y, set the next subitem's status to Z.**
2. **When an item's status changes to X, set its first subitem's status to Y.**

"First" and "next" follow the subitem order shown on the board.

## How it works

The templates use monday's built-in triggers ("When subitem status changes", "When status changes to something"). This server provides the two **actions** and the **dropdown fields** they need.

```text
User adds a template on a board (Automate → search "subitem Automation")
  -> monday calls /fields/subitem-status-columns and /fields/subitem-status-labels to fill the dropdowns

A status changes on the board
  -> monday runs its trigger, then calls /actions/set-next-subitem-status or /actions/set-first-subitem-status
  -> the server reads the parent item's subitems (board order) and writes the status
```

Every monday request carries a JWT signed with the app's **signing secret**. The server verifies it and uses the **short-lived API token** inside it (per tenant, valid 5 minutes) to call monday. No tenant credential is needed for the automations to run.

Edge cases return success without writing: the last subitem has no "next", an item with no subitems, and a subitem that already has the target label.

### Failure behavior

- Transient monday API failures (network, 429, 5xx, complexity) are tried up to 3 times within about 12 seconds.
- Dropdown endpoints return an empty list when monday cannot be read, and log the cause. An empty dropdown means: check the log.
- monday's native subitem trigger sends only the parent item, so the server reads the subitem board's **activity log** and gives each run one logged status change (`src/services/changedSubitem.js`). Subitems changed at the same moment therefore each update their own next one. If the log is unavailable, the most recently updated subitem is used.
- Limits of this method: claims are held in memory, so with several server instances two runs can claim the same change. If one subitem changes to the trigger label and another changes to a different label within a few seconds, the newer change can be picked.
- If a status write cannot be confirmed in that case, the run fails without a retry, because a retry could update the subitem after the intended one.

## Project structure

```text
src/
  index.js, app.js      server start and Express wiring
  config.js             settings and their validation
  runtimeEnv.js         loads settings and secrets on monday code
  routes/               HTTP endpoints: actions, fields, oauth, lifecycle, admin
  services/             what the automations do, and tenant cleanup
  domain/               pure rules: inputs, status labels, subitem order
  monday/               monday GraphQL client and queries
  oauth/                monday OAuth client and token refresh
  store/                tenant records in monday storage
  http/                 request authentication, errors, rate limit
  lib/                  shared helpers: logging, encryption, locks
scripts/                command-line tools
test/                   automated tests (test/support: test setup)
```

## Multi-tenant install and OAuth 2.1

Each tenant (monday account) installs the app from the share link or by opening `PUBLIC_BASE_URL/oauth/start`. That link uses monday's **new OAuth flow** with PKCE (S256) and `force_install_if_needed`, so one link installs the app and authorizes it.

| Step | Route | What happens |
| --- | --- | --- |
| Start | `GET /oauth/start` | PKCE pair; `state` = AES-GCM sealed {verifier, nonce, 10-min expiry}; nonce in an HttpOnly, Secure, SameSite=Lax cookie; redirect to `auth.monday.com/oauth2/authorize` |
| Callback | `GET /oauth/callback` | Verifies state and cookie, exchanges the code at `/oauth_ms/oauth/token` with `code_verifier`, stores tokens by `accountId` |
| Refresh | internal | Refreshes when under 5 minutes remain (JWT `exp`), saves the rotated single-use refresh token first, one refresh-and-retry on a 401, `invalid_grant` marks the tenant "re-authorize" |
| Uninstall | `POST /lifecycle/monday` | Verifies the JWT (client secret), revokes both tokens at `/oauth_ms/oauth/revoke`, deletes the tenant record |
| Operate | `/admin/...` | Requires `ADMIN_API_KEY`. List tenants, status, force refresh, revoke, migrate a legacy app token. Never returns token values |

### Installing on another tenant

Send the tenant's admin `PUBLIC_BASE_URL/oauth/start`. monday installs the app if needed, asks for consent, and returns to the callback, which stores the tenant's tokens.

A tenant that installs another way (for example from monday's share link) is recorded by the install webhook with status `pending_authorization` and no tokens. Automations already work for it through monday's short-lived tokens. Send its admin the same link to complete OAuth.

### Reading tenant records

```bash
curl -H "x-admin-key: $ADMIN_API_KEY" PUBLIC_BASE_URL/admin/oauth/accounts              # every tenant
curl -H "x-admin-key: $ADMIN_API_KEY" PUBLIC_BASE_URL/admin/oauth/accounts/<accountId>  # one tenant
```

On the machine that holds the local storage file, `npm run installs` (or `npm run installs -- <accountId>`) prints the same records without the server.

Status is `active`, `pending_authorization` or `reauth_required`. Token values are never returned.

### Where tenant data is stored

Tenant records are stored in **monday SecureStorage** through `@mondaycom/apps-sdk` (`src/store/mondayTokenStore.js`). Nothing is written to project files on monday code.

| Key | Value |
| --- | --- |
| `tenant:<accountId>` | One tenant record (below) |
| `tenants:index` | `{ "accountIds": ["26205066", "37703350"], "updatedAt": "..." }`. SecureStorage cannot list keys, so this index is used by `/admin` |

A tenant record is created on the install webhook or when the tenant's admin authorizes the app (`/oauth/start`), updated on every token refresh, and deleted on uninstall:

```json
{
  "accountId": "37703350",
  "accountName": "Example account",
  "accountSlug": "example",
  "accountTier": "pro",
  "installedAt": "2026-11-12T14:37:10.000Z",
  "userId": "121786972",
  "accessToken": "v1.<iv>.<tag>.<AES-256-GCM ciphertext>",
  "refreshToken": "v1.<iv>.<tag>.<AES-256-GCM ciphertext>",
  "accessExpiresAt": 1794580633000,
  "refreshExpiresAt": 1802272632000,
  "scope": "boards:write boards:read me:read",
  "tokenType": "Bearer",
  "status": "active",
  "lastError": null,
  "connectedAt": "2026-11-12T14:37:13.000Z",
  "updatedAt": "2026-11-12T14:37:13.000Z",
  "refreshedAt": null
}
```

- SecureStorage is encrypted and isolated per app by monday. Token fields are also sealed with `TOKEN_ENCRYPTION_KEY` before they are stored.
- `status` becomes `reauth_required` when monday rejects the refresh token; the tenant reconnects through `/oauth/start`.
- Boards, items and automations stay in monday.
- Limits: 7 requests per second per app and 1 write per second per key. Writes retry with backoff.
- Running locally, the SDK uses its encrypted mock file `local-secure-storage.db.json` (development only, git-ignored).
- To purge an account's data for privacy requests: `mapps storage:remove-data`, or `POST /admin/accounts/:accountId/cleanup`.

## Run locally

```bash
npm install
cp .env.example .env      # fill in values; npm run gen:key for TOKEN_ENCRYPTION_KEY and ADMIN_API_KEY
npm start                 # listens on PORT
npm run start:local       # same, but trusts the OS certificate store (corporate TLS inspection; Node 22.15+)
npm test
```

Expose that port over HTTPS for monday (VS Code Ports tab → forward the port → visibility **Public**) and put that URL in `PUBLIC_BASE_URL`.

## Deploy on monday code

```bash
npm install -g @mondaycom/apps-cli
mapps init                               # once: paste a monday API token
mapps code:push -a 10585380              # uploads this folder; monday builds and runs `npm start`

# plain settings
mapps code:env -a 10585380 -m set -k NODE_ENV -v production
mapps code:env -a 10585380 -m set -k LOG_LEVEL -v info
mapps code:env -a 10585380 -m set -k PUBLIC_BASE_URL -v https://<your-monday-code-url>
mapps code:env -a 10585380 -m set -k MONDAY_CLIENT_ID -v <client id>
mapps code:env -a 10585380 -m set -k MONDAY_API_VERSION -v 2025-10

# secrets
mapps code:secret -a 10585380 -m set -k MONDAY_SIGNING_SECRET -v <signing secret>
mapps code:secret -a 10585380 -m set -k MONDAY_CLIENT_SECRET -v <client secret>
mapps code:secret -a 10585380 -m set -k TOKEN_ENCRYPTION_KEY -v <npm run gen:key>
mapps code:secret -a 10585380 -m set -k ADMIN_API_KEY -v <npm run gen:key>
```

Then point the four feature URLs, the OAuth redirect URL and the app events webhook at the monday code URL, test on a draft version, and promote it. Logs: Developer Center → Host on monday → Logs, or `mapps code:logs`.

Tenants connected while the server ran locally must open `/oauth/start` once on the deployed app, because records saved by the local mock do not move to monday's SecureStorage.

## Developer Center setup

| Item | Value |
| --- | --- |
| Field: Subitem status column | Remote options `PUBLIC_BASE_URL/fields/subitem-status-columns`, depends on `boardId` |
| Field: Subitem status label | Remote options `PUBLIC_BASE_URL/fields/subitem-status-labels`, depends on `boardId`, `columnId` |
| Action: Set next subitem status | Run URL `PUBLIC_BASE_URL/actions/set-next-subitem-status` |
| Action: Change the first subitem status | Run URL `PUBLIC_BASE_URL/actions/set-first-subitem-status` |
| Templates | Template 1: monday trigger "When subitem status changes" + Set next subitem status. Template 2: "When status changes to something" + Change the first subitem status |
| OAuth & permissions | New OAuth flow on. Scopes: `boards:read`, `boards:write`, `me:read` (the `webhooks:*` scopes are no longer used and can be removed in the next version). Redirect URL `PUBLIC_BASE_URL/oauth/callback` |
| Webhooks | App events webhook `PUBLIC_BASE_URL/lifecycle/monday` |
| Share | Share app → All accounts (or specific accounts) |

Change features on a **draft** version, test with "Active for me", then **Promote to live**. Other accounts always get the live version.

## Production checklist

- `NODE_ENV=production`. The server refuses to start with http URLs, missing secrets, or `ALLOW_INSECURE_JWT` / `ALLOW_MISSING_AUTH` enabled.
- `.mappsignore` keeps `.env`, local storage and tests out of the upload. Check the uploaded file list on the first deployment.
- Secrets only in `mapps code:secret`, never in source or env files that are uploaded.
- `LOG_LEVEL=info`: one line per event with ids and outcomes. `debug` adds request bodies and board content.
- monday code can run several instances. Token refresh re-reads the record before refreshing, but there is no lock across instances; a rare simultaneous refresh can force one tenant to reconnect. The rate limiter is per instance.
- Rate limits: `/oauth` 30/min, `/admin` 60/min, `/lifecycle` 120/min per client IP.

## Routes

| Method | Path | Called by | Auth |
| --- | --- | --- | --- |
| GET | `/health` | load balancer, you | none |
| POST | `/fields/subitem-status-columns` | monday | monday JWT (signing secret) |
| POST | `/fields/subitem-status-labels` | monday | monday JWT |
| POST | `/fields/boards`, `/fields/item-status-columns`, `/fields/item-status-labels` | monday (optional fields) | monday JWT |
| POST | `/actions/set-next-subitem-status` | monday | monday JWT |
| POST | `/actions/set-first-subitem-status` | monday | monday JWT |
| GET | `/oauth/start`, `/oauth/callback` | tenant admin's browser | PKCE + sealed state + cookie |
| POST | `/lifecycle/monday` | monday app webhooks | JWT (client secret) |
| GET/POST | `/admin/...` | operator | `ADMIN_API_KEY` |
