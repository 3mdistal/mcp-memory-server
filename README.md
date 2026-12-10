# mcp-memory

A stateless MCP server on Cloudflare Workers that stores notes in D1. Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`) and zod v4.

- **Endpoint:** `POST /mcp` (Streamable HTTP). Each request gets a fresh server and no session is kept. It serves 2026-07-28 clients and, through the SDK's stateless fallback, 2025-era clients. `GET`/`DELETE /mcp` return 405, and other paths return 404.
- **Sign-in:** `/mcp` needs an OAuth access token. The Worker is its own OAuth authorization server ([`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)) and signs people in with GitHub, following Cloudflare's `remote-mcp-github-oauth` template. Only the numeric GitHub user IDs in `ALLOWED_GITHUB_IDS` get a token (IDs, because a login can be renamed and then registered by someone else). Anyone else sees "Access refused" at sign-in, with their user ID, so they can send it to you. The list is checked again on every `/mcp` request, so removing an ID and redeploying cuts off tokens already issued to it. Without a token, `/mcp` answers 401 with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`, which MCP clients follow on their own.
- **Origin check:** if a request has an `Origin` header, it must come from localhost (the hostnames in `ALLOWED_ORIGIN_HOSTNAMES`, `wrangler.jsonc`) or the server's own address, otherwise the server returns 403. Requests without an Origin header (non-browser MCP clients) are allowed.
- **Tools:**
  - `remember(topic, text)` saves a note and returns its `id`.
  - `recall(query)` runs a full-text search for any word of the query in any form and returns up to 10 notes, best match first, then newest.
  - `forget(id)` marks one note forgotten, so `recall` stops returning it, and confirms it with its id. The row stays in D1. It's annotated `destructiveHint: true`, so apps can ask before calling it.
  - `restore(id)` brings a forgotten note back, so `recall` finds it again.
- **Who saved what:** each note records the GitHub login that saved it in `created_by` and the app they saved it with in `created_with`, and `recall` returns both. The app name is the one the app gave when it registered itself, so it's a label, not proof.

## Sign-in flow

| Route | What it does |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | Discovery metadata (served by the library) |
| `POST /register` | Dynamic client registration (library) |
| `GET /authorize` | Consent page: which app is asking and where the tokens go. Deny returns `access_denied` to the app |
| `POST /authorize` | On Continue, redirects to GitHub with a browser-bound `state` and PKCE. No GitHub scopes are requested |
| `GET /callback` | Exchanges GitHub's code, reads the user, refuses them unless their ID is allowed, then issues the grant |
| `POST /token` | Code and refresh-token exchange (library). Access tokens last 1 hour, refresh tokens 30 days |

The GitHub token is used once to read the user's login and ID and is not stored. Grants, clients and tokens live in the `OAUTH_KV` namespace.

## Configuration

| Name | Kind | Value |
| --- | --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | secrets | From your GitHub OAuth app |
| `ALLOWED_GITHUB_IDS` | var | Comma-separated numeric GitHub user IDs (`id` at `https://api.github.com/users/<login>`). Empty lets nobody in |
| `OAUTH_KV` | KV binding | OAuth state, clients, grants and tokens |
| `DB` | D1 binding | The notes |

There's no URL to configure: every token is bound to the address the request came in on (`https://mcp-memory.<subdomain>.workers.dev/mcp` once deployed, `http://localhost:8787/mcp` under `npm run dev`). `wrangler.jsonc` holds no database or namespace ids, because the first deploy creates both.

## Local development

```sh
npm install
npm run dev        # applies migrations to the local database, then serves http://localhost:8787/mcp
```

Local dev needs no Cloudflare login: D1 and KV are simulated. To sign in locally, create a GitHub OAuth app for local use (github.com → Settings → Developer settings → OAuth Apps → New OAuth App) with Homepage URL `http://localhost:8787` and Redirect URI `http://localhost:8787/callback`, then `cp .dev.vars.example .dev.vars` and fill in its client id and secret and your GitHub user ID. Connect a client (for example `npx @modelcontextprotocol/inspector`) to `http://localhost:8787/mcp`, and it opens the sign-in in your browser.

## Deploy

Set `ALLOWED_GITHUB_IDS` in `wrangler.jsonc` to your numeric GitHub user ID, the `id` at `https://api.github.com/users/<your-login>` (comma-separate more), then:

```sh
npm run deploy     # creates the D1 database and KV namespace the first time, deploys, applies migrations
```

It prints the Worker's address, `https://mcp-memory.<subdomain>.workers.dev`. Create a GitHub OAuth app for it with that address as the Homepage URL and the address plus `/callback` as the Redirect URI, then store its credentials (each command deploys the change):

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Then connect a client to `https://mcp-memory.<subdomain>.workers.dev/mcp`. After changing `ALLOWED_GITHUB_IDS`, run `npm run deploy` again.

If a first deploy fails after it created the KV namespace, the retry stops with "The KV Namespace "mcp-memory-oauth-kv" already exists". Delete that empty namespace (`npx wrangler kv namespace list`, then `npx wrangler kv namespace delete --namespace-id <id>`) and deploy again.

## Search

Migration `0001` creates `notes` and an external-content FTS5 index, `notes_fts`, on `topic` and `text`, using the `porter` tokenizer. Triggers keep the index in sync with the table. SQLite's porter stemmer is not consistent across word forms: it stores "deploys" as `deploi` but "deployment" as `deploy`. To work around this, `recall` reduces each query word to a base and searches the base with common suffixes, so deploy, deploys, deployed, deploying and deployment all match each other. Results are ranked by `bm25`, and a match in the topic counts twice as much as a match in the text.
