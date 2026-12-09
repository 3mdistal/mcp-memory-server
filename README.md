# mcp-memory

The code from one run of [How to build your own MCP server](https://www.builder.io/blog/mcp-server). Claude Code wrote it from the article's spec and sign-in prompt; I deployed it to Cloudflare and connected Codex, Cursor and Claude to it. Read it before you run it, as the article suggests: your own run of the spec will come out different.

The ids in `wrangler.jsonc` are placeholders. Local development works with them as they are; before you deploy, replace them with your own, and put your GitHub login in `ALLOWED_GITHUB_LOGINS`.

A stateless MCP server on Cloudflare Workers that stores notes in D1. Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and zod v4.

- **Endpoint:** `POST /mcp` (Streamable HTTP). Each request gets a fresh server and no session is kept. It serves 2026-07-28 clients and, through the SDK's stateless fallback, 2025-era clients. `GET`/`DELETE /mcp` return 405, and other paths return 404.
- **Sign-in:** `/mcp` needs an OAuth access token. The Worker is its own OAuth authorization server ([`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)) and signs people in with GitHub, following Cloudflare's `remote-mcp-github-oauth` template. Only the GitHub logins in `ALLOWED_GITHUB_LOGINS` get a token: anyone else sees "Access refused" at sign-in. The list is checked again on every `/mcp` request, so removing a login cuts off tokens already issued to it. Without a token, `/mcp` answers 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which MCP clients follow on their own.
- **Origin check:** if a request has an `Origin` header, its hostname must be in `ALLOWED_ORIGIN_HOSTNAMES` (`wrangler.jsonc`), otherwise the server returns 403. Requests without an Origin header (non-browser MCP clients) are allowed.
- **Tools:**
  - `remember(topic, text)` saves a note and returns its `id`.
  - `recall(query)` runs a full-text search for any word of the query in any form and returns up to 10 notes, best match first.
  - `forget(id)` deletes one note and confirms it.

## Sign-in flow

| Route | What it does |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | Discovery metadata (served by the library) |
| `POST /register` | Dynamic client registration (library) |
| `GET /authorize` | Consent page: which app is asking and where the tokens go. Deny returns `access_denied` to the app |
| `POST /authorize` | On Continue, redirects to GitHub with a browser-bound `state` and PKCE. No GitHub scopes are requested |
| `GET /callback` | Exchanges GitHub's code, reads the login, refuses it unless it's allowed, then issues the grant |
| `POST /token` | Code and refresh-token exchange (library). Access tokens last 1 hour, refresh tokens 30 days |

The GitHub token is used once to read the login and is not stored. Grants, clients and tokens live in the `OAUTH_KV` namespace.

## Configuration

| Name | Kind | Value |
| --- | --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secrets | From your GitHub OAuth app |
| `ALLOWED_GITHUB_LOGINS` | var | Comma-separated GitHub logins, case-insensitive. Empty lets nobody in |
| `MCP_RESOURCE` | var | The URL clients connect to, ending in `/mcp`. Every token is bound to it |
| `OAUTH_KV` | KV binding | OAuth state, clients, grants and tokens |
| `DB` | D1 binding | The notes |

## Local development

Create a GitHub OAuth app for local use (github.com → Settings → Developer settings → OAuth Apps → New OAuth App) with Homepage URL `http://localhost:8787` and Authorization callback URL `http://localhost:8787/callback`. Then:

```sh
npm install
cp .dev.vars.example .dev.vars              # fill in the client id/secret and your GitHub login
npm run db:migrate:local
npm run dev                                 # http://localhost:8787/mcp
```

Local dev needs no Cloudflare login: D1 and KV are simulated, and the placeholder ids in `wrangler.jsonc` work. Connect a client (for example `npx @modelcontextprotocol/inspector`) to `http://localhost:8787/mcp`, and it opens the sign-in in your browser.

## Deploy

```sh
npx wrangler d1 create mcp-memory           # paste the database_id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV   # paste the id into wrangler.jsonc
```

Create a second GitHub OAuth app for production with Homepage URL `https://mcp-memory.<subdomain>.workers.dev` and callback URL `https://mcp-memory.<subdomain>.workers.dev/callback`. In `wrangler.jsonc`, set `MCP_RESOURCE` to `https://mcp-memory.<subdomain>.workers.dev/mcp` and `ALLOWED_GITHUB_LOGINS` to your login(s). Then:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npm run db:migrate:remote
npm run deploy
```

Then connect a client to `https://mcp-memory.<subdomain>.workers.dev/mcp`.

## Search

Migration `0001` creates `notes` and an external-content FTS5 index, `notes_fts`, on `topic` and `text`, using the `porter` tokenizer. Triggers keep the index in sync with the table. SQLite's porter stemmer is not consistent across word forms: it stores "deploys" as `deploi` but "deployment" as `deploy`. To work around this, `recall` reduces each query word to a base and searches the base with common suffixes, so deploy, deploys, deployed, deploying and deployment all match each other. Results are ranked by `bm25`, and a match in the topic counts twice as much as a match in the text.
