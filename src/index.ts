import { env } from 'cloudflare:workers';
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import { createMcpHandler, McpServer, originValidationResponse } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type AuthEnv, githubHandler, isAllowedId, type Props } from './github-auth';

const INSTRUCTIONS = `This server is a long-term memory that persists across conversations.

- When the user states a decision ("we'll use Postgres", "ship on Fridays") or a preference ("I prefer tabs", "keep answers short"), call remember to save it, with a short topic and the statement in your own words, complete enough to make sense later without this conversation.
- Before answering a question about past work, earlier decisions, or the user's preferences, call recall with the key words of the question and base your answer on what it returns. If nothing comes back, say you have no record rather than guessing.
- When a saved note turns out wrong or the user retracts it, call forget with its id, then remember the corrected version if there is one. If the user wants a forgotten note back, call restore with its id.`;

const MAX_RESULTS = 10;

const noteSchema = z.object({
    id: z.number().int().describe('Note id; pass to forget to remove the note.'),
    topic: z.string(),
    text: z.string(),
    created_at: z.string().describe('UTC timestamp, ISO 8601.'),
    created_by: z.string().optional().describe('GitHub login of whoever saved it, when known.'),
    created_with: z.string().optional().describe('Name of the app it was saved with, as the app registered itself, when known.')
});
type Note = z.infer<typeof noteSchema>;

const MAX_QUERY_WORDS = 16;
const SUFFIXES = ['s', 'es', 'ed', 'ing', 'er', 'ers', 'ment', 'ments', 'ion', 'ions'];

/**
 * The forms of one word to search for. The index uses SQLite's porter stemmer,
 * which is not consistent across forms (it stores "deploy" and "deploys" as
 * "deploi" but "deployment" as "deploy"), so stemming the query word alone can
 * miss notes. Instead, strip a common suffix to get a base, then search the
 * base with each suffix; the stemmer maps every form onto whatever the index holds.
 */
function wordForms(word: string): string[] {
    const bases = new Set([word]);
    for (const suffix of SUFFIXES) {
        if (word.endsWith(suffix) && word.length - suffix.length >= 3) bases.add(word.slice(0, -suffix.length));
    }
    const forms = new Set<string>();
    for (const base of bases) {
        forms.add(base);
        for (const suffix of SUFFIXES) forms.add(base + suffix);
    }
    return [...forms];
}

/**
 * Turns free text into an FTS5 query that matches ANY of its words, in any form.
 * Every term is a quoted string, so FTS5 operators and punctuation in the input are inert.
 */
function toAnyWordQuery(query: string): string | undefined {
    const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, MAX_QUERY_WORDS);
    if (!words.length) return undefined;
    // Short words (ids, "d1", "ci") are searched as written.
    return words.map(w => `(${(w.length < 4 ? [w] : wordForms(w)).map(f => `"${f}"`).join(' OR ')})`).join(' OR ');
}

function buildServer(db: D1Database, user: Props): McpServer {
    const server = new McpServer({ name: 'mcp-memory', version: '1.0.0' }, { instructions: INSTRUCTIONS });

    server.registerTool(
        'remember',
        {
            title: 'Remember a note',
            description:
                'Save a note to long-term memory so it can be found in later conversations. ' +
                'Call this when the user states a decision, a preference, or a fact about their work worth keeping, ' +
                'or asks you to remember something. Write the text so it stands on its own. ' +
                'Returns the new note id (needed to forget it later) and its creation time.',
            inputSchema: z.object({
                topic: z
                    .string()
                    .trim()
                    .min(1)
                    .max(200)
                    .describe('A few words naming what the note is about, e.g. "deployment process" or "code style".'),
                text: z
                    .string()
                    .trim()
                    .min(1)
                    .max(10_000)
                    .describe('The note itself: the decision, preference, or fact, with enough context to understand later.')
            }),
            outputSchema: z.object({ id: z.number().int(), created_at: z.string() }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
        },
        async ({ topic, text }) => {
            const row = await db
                .prepare('INSERT INTO notes (topic, text, created_by, created_with) VALUES (?1, ?2, ?3, ?4) RETURNING id, created_at')
                .bind(topic, text, user.login, user.app)
                .first<{ id: number; created_at: string }>();
            if (!row) throw new Error('Insert returned no row.');
            return {
                content: [{ type: 'text', text: `Saved note ${row.id} (topic: ${topic}).` }],
                structuredContent: row
            };
        }
    );

    server.registerTool(
        'recall',
        {
            title: 'Recall notes',
            description:
                'Search long-term memory. Call this before answering any question about past work, earlier decisions, ' +
                "or the user's preferences, and whenever earlier context might change your answer. " +
                'Matches notes containing ANY word of the query in any form (deploy, deploys, deployment), ' +
                'searching both topic and text. ' +
                `Returns up to ${MAX_RESULTS} notes, best match first, each with id, topic, text, created_at and, when known, ` +
                'created_by (who saved it) and created_with (the app they saved it with); ' +
                'returns an empty list when nothing matches.',
            inputSchema: z.object({
                query: z
                    .string()
                    .min(1)
                    .max(1_000)
                    .describe('Key words to look for, e.g. "deployment database choice". Extra words widen the search; they never exclude notes.')
            }),
            outputSchema: z.object({ notes: z.array(noteSchema) }),
            annotations: { readOnlyHint: true, openWorldHint: false }
        },
        async ({ query }) => {
            const match = toAnyWordQuery(query);
            if (!match) {
                return {
                    content: [{ type: 'text', text: 'The query has no searchable words. Use letters or digits.' }],
                    isError: true
                };
            }
            // bm25: lower is better; topic hits weigh twice as much as text hits.
            const { results } = await db
                .prepare(
                    `SELECT n.id, n.topic, n.text, n.created_at, n.created_by, n.created_with
                     FROM notes_fts
                     JOIN notes AS n ON n.id = notes_fts.rowid
                     WHERE notes_fts MATCH ?1 AND n.deleted_at IS NULL
                     ORDER BY bm25(notes_fts, 2.0, 1.0), n.created_at DESC
                     LIMIT ?2`
                )
                .bind(match, MAX_RESULTS)
                .all<Omit<Note, 'created_by' | 'created_with'> & { created_by: string | null; created_with: string | null }>();
            // Leave created_by and created_with out when nothing is recorded, rather than sending null.
            const notes: Note[] = results.map(({ created_by, created_with, ...n }) => ({
                ...n,
                ...(created_by ? { created_by } : {}),
                ...(created_with ? { created_with } : {})
            }));
            const savedBy = (n: Note) =>
                n.created_by ? `, saved by ${n.created_by}${n.created_with ? ` with ${n.created_with}` : ''}` : '';
            const text = notes.length
                ? notes.map(n => `[${n.id}] ${n.topic} (${n.created_at}${savedBy(n)})\n${n.text}`).join('\n\n')
                : 'No matching notes.';
            return { content: [{ type: 'text', text }], structuredContent: { notes } };
        }
    );

    server.registerTool(
        'forget',
        {
            title: 'Forget a note',
            description:
                'Forget one note by id, so recall stops returning it. The note stays in the database, marked forgotten, ' +
                'and restore brings it back. Call this when the user asks you to forget something, ' +
                'or when a note is wrong or outdated (then remember the corrected version). ' +
                'Get the id from recall first. Returns the forgotten note\'s id and topic, or an error if no note has that id.',
            inputSchema: z.object({
                id: z.number().int().positive().describe('The id of the note to forget, as returned by recall or remember.')
            }),
            outputSchema: z.object({ id: z.number().int(), topic: z.string() }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
        },
        async ({ id }) => {
            const row = await db
                .prepare(
                    "UPDATE notes SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') " +
                        'WHERE id = ?1 AND deleted_at IS NULL RETURNING id, topic'
                )
                .bind(id)
                .first<{ id: number; topic: string }>();
            if (!row) {
                return { content: [{ type: 'text', text: `No note with id ${id}, or it was already forgotten; nothing changed.` }], isError: true };
            }
            return {
                content: [{ type: 'text', text: `Forgot note ${row.id} (topic: ${row.topic}). restore with id ${row.id} brings it back.` }],
                structuredContent: row
            };
        }
    );

    server.registerTool(
        'restore',
        {
            title: 'Restore a forgotten note',
            description:
                'Bring back a note that forget removed, by its id, so recall finds it again. ' +
                'Call this when the user asks to undo a forget or wants a forgotten note back. ' +
                'The id is in forget\'s reply. Returns the restored note\'s id and topic, or an error if no forgotten note has that id.',
            inputSchema: z.object({
                id: z.number().int().positive().describe('The id of the forgotten note, as forget returned it.')
            }),
            outputSchema: z.object({ id: z.number().int(), topic: z.string() }),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
        },
        async ({ id }) => {
            const row = await db
                .prepare('UPDATE notes SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL RETURNING id, topic')
                .bind(id)
                .first<{ id: number; topic: string }>();
            if (!row) {
                return { content: [{ type: 'text', text: `No forgotten note with id ${id}; nothing changed.` }], isError: true };
            }
            return {
                content: [{ type: 'text', text: `Restored note ${row.id} (topic: ${row.topic}).` }],
                structuredContent: row
            };
        }
    );

    return server;
}

const allowedOriginHostnames = String(env.ALLOWED_ORIGIN_HOSTNAMES ?? '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);

/** Reached only with a valid access token for this address; the OAuth provider answers 401 otherwise. */
const mcpApi = {
    async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
        const { pathname } = new URL(request.url);
        if (pathname !== '/mcp') return new Response('Not found', { status: 404 });

        const props = ctx.props as Props; // set by completeAuthorization() at sign-in

        // The allowlist is checked at sign-in and again here, so removing an id from
        // ALLOWED_GITHUB_IDS cuts off tokens already issued to it.
        if (!isAllowedId(props.githubId)) {
            return new Response(`GitHub user ${props.login} (id ${props.githubId}) is not allowed.`, { status: 403 });
        }

        // A request with an Origin header must come from localhost or this server's own address
        // (403 otherwise); a missing Origin (non-browser client) passes.
        // A fresh McpServer per request, saving notes under this user and app; no session state is kept.
        // 2025-era clients are served by the SDK's stateless fallback (no session id; GET/DELETE answer 405).
        const mcp = createMcpHandler(() => buildServer(env.DB, props), { legacy: 'stateless' });
        const ownHostname = new URL(request.url).hostname;
        return originValidationResponse(request, [...allowedOriginHostnames, ownHostname]) ?? mcp.fetch(request);
    }
};

// Every token is bound to the address clients connect to: https://mcp-memory.<subdomain>.workers.dev/mcp
// once deployed, http://localhost:8787/mcp under `npm run dev`. It's read from the first request to
// each address, so there's no URL to configure and the first deploy works before you know it.
const providers = new Map<string, OAuthProvider<AuthEnv>>();

function providerFor(resource: string): OAuthProvider<AuthEnv> {
    let provider = providers.get(resource);
    if (!provider) {
        provider = new OAuthProvider<AuthEnv>({
            apiRoute: '/mcp',
            apiHandler: mcpApi,
            defaultHandler: githubHandler,
            authorizeEndpoint: '/authorize',
            tokenEndpoint: '/token',
            clientRegistrationEndpoint: '/register',
            resourceMetadata: { resource, resource_name: 'mcp-memory' }
        });
        providers.set(resource, provider);
    }
    return provider;
}

export default {
    fetch(request: Request, env: AuthEnv, ctx: ExecutionContext): Promise<Response> {
        return providerFor(new URL('/mcp', request.url).href).fetch(request, env, ctx);
    }
};
