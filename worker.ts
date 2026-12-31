/**
 * App Worker — Hono-based Cloudflare Worker for DeepSpace apps.
 *
 * Each app owns its RecordRoom DOs. Schemas are baked in at deploy time.
 *
 * Handles:
 *   - WebSocket → app's own RecordRoom DO (real-time data)
 *   - Auth proxy → auth-worker (same-origin cookies)
 *   - Integration proxy → api-worker (LLM, search, etc.)
 *   - AI chat (Vercel AI SDK + DeepSpace proxy)
 *   - Server actions (app-defined, bypass user RBAC)
 *   - Scoped R2 file storage
 *   - HMAC-authenticated cron
 *   - Static asset serving with SPA fallback
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import {
  apiWorkerFetch,
  authenticatedRoomRequest,
  authWorkerFetch,
  BROWSER_PROXY_ROUTES,
  createActionTools,
  createDeepSpaceAI,
  integrationConfig,
  integrationHeaders,
  integrationPath,
  isPlatformReservedPath,
  lookupOwn,
  platformWorkerFetch,
  resolveAppMembership,
  SAFE_PATH_SEGMENT,
  SESSION_COOKIE,
  socialSignInComplete,
  socialSignInStart,
  verifyJwt,
  workerErrorHandler,
} from 'deepspace/worker'
import type { JwtVerifierConfig, VerifyResult } from 'deepspace/worker'
import {
  RecordRoom,
  YjsRoom,
  CanvasRoom,
  PresenceRoom,
  CronRoom,
} from 'deepspace/worker'
import type { DOManifest, DOBindings } from 'deepspace/worker'
import { createUIMessageStreamResponse, isStepCount, streamText, toUIMessageStream } from 'ai'
import type { ModelMessage } from 'ai'
import { actions } from './src/actions/index.js'
import { tasks as cronTasks, runTask as runCronTask } from './src/cron.js'
import { schemas } from './src/schemas.js'
import { SCOPE_ID } from './src/scope.js'
import { integrations } from './src/integrations.js'
import { buildSystemPrompt, buildReadOnlyTools } from './src/ai/tools.js'
import { DOCS_ASSISTANT_MODEL_ID, CHAT_MAX_OUTPUT_TOKENS } from './src/ai/models.js'
import { reachesUserNamespace } from './src/lib/file-proxy-scope.js'

// =============================================================================
// DO Manifest — declares all Durable Objects for dynamic deploy bindings
// =============================================================================

export const __DO_MANIFEST__ = [
  { binding: 'RECORD_ROOMS', className: 'AppRecordRoom', sqlite: true },
  { binding: 'YJS_ROOMS', className: 'AppYjsRoom', sqlite: true },
  { binding: 'CANVAS_ROOMS', className: 'AppCanvasRoom', sqlite: true },
  { binding: 'PRESENCE_ROOMS', className: 'AppPresenceRoom', sqlite: true },
  { binding: 'CRON_ROOMS', className: 'AppCronRoom', sqlite: true },
] as const satisfies DOManifest

// =============================================================================
// Durable Objects — extend to customize behavior
// =============================================================================

export class AppRecordRoom extends RecordRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, schemas, { ownerUserId: env.OWNER_USER_ID })
  }
}

export class AppYjsRoom extends YjsRoom<Env> {}
export class AppCanvasRoom extends CanvasRoom<Env> {}
export class AppPresenceRoom extends PresenceRoom<Env> {}

export class AppCronRoom extends CronRoom<Env> {
  constructor(state: DurableObjectState, env: Env) {
    super(state, env, { tasks: cronTasks })
  }
  protected async onTask(taskName: string): Promise<void> {
    await runCronTask(taskName, this.env)
  }
}

// =============================================================================
// Types
// =============================================================================

export interface Env extends DOBindings<typeof __DO_MANIFEST__> {
  ASSETS: Fetcher
  PLATFORM_WORKER?: Fetcher
  PLATFORM_WORKER_URL?: string
  /** Minted on first deploy; proxies omit app identity when it is absent. */
  APP_IDENTITY_TOKEN?: string
  API_WORKER?: Fetcher
  API_WORKER_URL?: string
  AUTH_JWT_PUBLIC_KEY: string
  AUTH_JWT_ISSUER: string
  AUTH_WORKER_URL: string
  APP_NAME: string
  /** "true" only under `deepspace dev` and `deepspace test`, never when deployed. */
  DEEPSPACE_DEV?: string
  DEEPSPACE_APP_ID: string
  OWNER_USER_ID: string
  /**
   * Long-lived JWT minted for the app owner at deploy time. Server-side
   * code (actions, cron, AI helpers) uses this to authenticate to the
   * api-worker for developer-billed calls — the owner is billed because
   * they are the JWT subject.
   */
  APP_OWNER_JWT: string
}

type AppContext = { Bindings: Env }

// =============================================================================
// App
// =============================================================================

const app = new Hono<AppContext>()
app.use('/api/*', cors())

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function jwtConfig(env: Env): JwtVerifierConfig {
  return { publicKey: env.AUTH_JWT_PUBLIC_KEY, issuer: env.AUTH_JWT_ISSUER }
}

async function resolveAuth(req: Request, env: Env): Promise<VerifyResult | null> {
  const header = req.headers.get('Authorization')
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return null
  return (await verifyJwt(jwtConfig(env), token)).result
}

/**
 * The user's role, read from the room this app's data lives in. The SDK's
 * `resolveAppRole` reads `app:<DEEPSPACE_APP_ID>`, which is empty here, so it
 * would treat everyone but the owner as a viewer.
 */
async function appRole(env: Env, userId: string) {
  const membership = await resolveAppMembership(env, userId, undefined, { room: SCOPE_ID })
  return membership?.role ?? 'viewer'
}

/** Drop caller-supplied app identity and attach this app's own, if it has one. */
function reassertAppIdentity(headers: Headers, env: Env): void {
  headers.delete('x-app-identity-token')
  headers.delete('x-app-id')
  if (!env.APP_IDENTITY_TOKEN) return
  headers.set('x-app-identity-token', env.APP_IDENTITY_TOKEN)
  headers.set('x-app-id', env.DEEPSPACE_APP_ID)
}

// ---------------------------------------------------------------------------
// Social OAuth redirect + code exchange
// ---------------------------------------------------------------------------

// Return to the page sign-in started on, or to the home page if it named none.
app.get('/api/auth/social-redirect', (c) => socialSignInStart(c.req.raw, c.env))

app.get('/api/auth/oauth-complete', (c) => socialSignInComplete(c.req.raw, c.env, { home: '/' }))

// ---------------------------------------------------------------------------
app.all('/api/auth/sign-out', async (c) => {
  try {
    await authWorkerFetch(c.env, '/api/auth/sign-out', {
      method: c.req.method,
      headers: c.req.raw.headers,
      body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
    })
  } catch {
    // Always expire the app-scoped cookie, even if auth-worker is unavailable.
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
    },
  })
})

// ---------------------------------------------------------------------------
// Auth proxy → auth-worker (same-origin cookies)
// ---------------------------------------------------------------------------

app.all('/api/auth/*', async (c) => {
  const url = new URL(c.req.url)
  const res = await authWorkerFetch(c.env, url.pathname + url.search, {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
  })
  const headers = new Headers(res.headers)
  const setCookie = headers.get('set-cookie')
  if (setCookie) {
    headers.set('set-cookie', setCookie.replace(/;\s*Domain=[^;]*/gi, ''))
  }
  return new Response(res.body, { status: res.status, headers })
})

// ---------------------------------------------------------------------------
// Debug routes are available only in local dev and tests, and then only to a
// verified app admin: the Durable Object handlers behind them can read and
// mutate any record in the app, so the flag alone is not a gate.
app.all('/api/debug/*', async (c) => {
  if (c.env.DEEPSPACE_DEV !== 'true') return c.notFound()
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'unauthorized' }, 401)
  if ((await appRole(c.env, auth.userId)) !== 'admin') {
    return c.json({ error: 'forbidden' }, 403)
  }
  const stub = c.env.RECORD_ROOMS.get(c.env.RECORD_ROOMS.idFromName(SCOPE_ID))
  return stub.fetch(c.req.raw)
})

// ---------------------------------------------------------------------------
// Integrations proxy → api-worker
// ---------------------------------------------------------------------------

app.get('/api/integrations', async (c) => {
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations')
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Failed to fetch integration catalog' }, 502)
  }
})

// OAuth connection management is always user-billed.
app.get('/api/integrations/status', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  try {
    const res = await apiWorkerFetch(c.env, '/api/integrations/status', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Status proxy failed' }, 502)
  }
})

app.delete('/api/integrations/oauth/:provider/disconnect', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Sign in required' }, 401)
  const token = c.req.header('Authorization')?.slice(7)
  const provider = c.req.param('provider')
  // A plain identifier only: the name becomes an api-worker path segment.
  if (!SAFE_PATH_SEGMENT.test(provider)) return c.json({ error: 'Unknown provider' }, 404)
  try {
    const res = await apiWorkerFetch(
      c.env,
      `/api/integrations/oauth/${encodeURIComponent(provider)}/disconnect`,
      {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
    )
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch {
    return c.json({ error: 'Disconnect proxy failed' }, 502)
  }
})

app.all('/api/integrations/:name/:endpoint', async (c) => {
  const integrationName = c.req.param('name')
  // Plain identifiers only, and only integrations listed in src/integrations.ts.
  const target = integrationPath(integrationName, c.req.param('endpoint'))
  const config = target ? integrationConfig(integrations, integrationName) : undefined
  if (!target || !config) {
    return c.json(
      { error: `Integration "${integrationName}" is not enabled for this app. Add it to src/integrations.ts.` },
      404,
    )
  }
  const billingMode = config.billing ?? 'developer'

  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth && (billingMode === 'user' || !config.anonymous)) {
    return c.json({ error: 'Sign in required for this integration' }, 401)
  }

  const authHeader = c.req.header('Authorization') ?? ''
  const callerJwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const headers = integrationHeaders(
    c.env,
    billingMode,
    callerJwt,
    c.req.header('Content-Type') ?? 'application/json',
  )
  if (!headers) {
    return billingMode === 'user'
      ? c.json({ error: 'Sign in required for this integration' }, 401)
      : c.json({ error: 'This app has no owner token yet (APP_OWNER_JWT); deploy it or run `deepspace dev start`.' }, 503)
  }

  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  const body = hasBody ? await c.req.text() : undefined

  try {
    const res = await apiWorkerFetch(c.env, target, {
      method: c.req.method,
      headers,
      body,
    })
    return new Response(res.body, { status: res.status, headers: res.headers })
  } catch (err) {
    console.error('[integration-proxy] failed:', err)
    return c.json({ error: 'Integration proxy failed' }, 502)
  }
})

// ---------------------------------------------------------------------------
// WebSocket routes
// ---------------------------------------------------------------------------

/**
 * Identity on the worker → Durable Object hop travels in verified headers.
 * `authenticatedRoomRequest` strips `token`, the legacy identity query
 * params and the inbound identity headers off whatever the client sent,
 * then re-applies `userId`/`userName`/`userEmail`/`userImageUrl` from the
 * verified JWT (plus `role`, when a route supplies one). Three states:
 * no token = anonymous (the SDK's allowAnonymous flow), invalid token =
 * 401, valid token = JWT identity.
 *
 * The forwarded name is what lets the RecordRoom's `registerUser` write a
 * real display name into the `users` row on first connect; without it the
 * SDK falls back to "Anonymous" and that name gets stamped into every UI
 * surface that reads the row (owner labels in the doc list, the
 * InviteDialog, etc.).
 */
function wsRoute(
  doNamespace: (env: Env) => DurableObjectNamespace,
  extraIdentity?: (auth: VerifyResult, env: Env) => { role?: string } | Promise<{ role?: string }>,
) {
  return async (c: Context<AppContext>) => {
    const id = c.req.param('roomId') ?? c.req.param('docId') ?? c.req.param('scopeId')
    if (!id) return new Response('Not found', { status: 404 })
    const token = new URL(c.req.url).searchParams.get('token')

    let auth: VerifyResult | null = null
    if (token) {
      auth = (await verifyJwt(jwtConfig(c.env), token)).result
      if (!auth) return new Response('Unauthorized', { status: 401 })
    }

    const roomRequest = authenticatedRoomRequest(
      c.req.raw,
      auth,
      auth ? await extraIdentity?.(auth, c.env) : undefined,
    )
    const ns = doNamespace(c.env)
    const stub = ns.get(ns.idFromName(id))
    return stub.fetch(roomRequest)
  }
}

app.get('/ws/:roomId', wsRoute((env) => env.RECORD_ROOMS))

type DocsYjsRole = 'admin' | 'member' | 'viewer'

interface DocumentRecordForAccess {
  ownerId?: string
  collaborators?: string
  editors?: string
}

type DocumentAccessLookup =
  | { kind: 'found'; doc: DocumentRecordForAccess }
  | { kind: 'not-docs-room' }
  | { kind: 'error' }

function parseAccessList(raw: string | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/**
 * The DeepSpace SDK's tools/execute handler reads identity from the
 * `X-User-Id` and `X-App-Action` headers (NOT from the request body
 * or query string). Sending them anywhere else silently falls back to
 * `userRole = "viewer"`, which the docs schema's `viewer.read = false`
 * then denies — so the YJS gate below was returning 403 to every owner
 * trying to open their own freshly-created document.
 */
async function getDocumentForAccess(
  env: Env,
  docId: string,
): Promise<DocumentAccessLookup> {
  const stub = env.RECORD_ROOMS.get(env.RECORD_ROOMS.idFromName(SCOPE_ID))
  try {
    const res = await stub.fetch(
      new Request('https://internal/api/tools/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': env.OWNER_USER_ID,
          'X-App-Action': 'true',
        },
        body: JSON.stringify({
          tool: 'records.get',
          params: { collection: 'documents', recordId: docId },
        }),
      }),
    )
    const json = (await res.json()) as {
      success?: boolean
      error?: string
      data?: { record?: { data?: DocumentRecordForAccess } }
    }
    if (json.success && json.data?.record?.data) {
      return { kind: 'found', doc: json.data.record.data }
    }
    if (
      json.error?.startsWith('Record not found') ||
      json.error?.startsWith('Schema not registered for collection: documents')
    ) {
      return { kind: 'not-docs-room' }
    }
    return { kind: 'error' }
  } catch {
    return { kind: 'error' }
  }
}

async function resolveDocsYjsRole(
  env: Env,
  docId: string,
  userId: string,
): Promise<DocsYjsRole | null> {
  const lookup = await getDocumentForAccess(env, docId)
  if (lookup.kind === 'not-docs-room') return 'member'
  if (lookup.kind === 'error') return null

  const { doc } = lookup
  if (doc.ownerId === userId || userId === env.OWNER_USER_ID) return 'admin'

  const editors = parseAccessList(doc.editors)
  if (editors.includes(userId)) return 'member'

  const collaborators = parseAccessList(doc.collaborators)
  if (collaborators.includes(userId)) return 'viewer'

  return null
}

app.get('/ws/yjs/:docId', async (c) => {
  const docId = c.req.param('docId')
  const url = new URL(c.req.url)
  const token = url.searchParams.get('token')
  const auth = token ? (await verifyJwt(jwtConfig(c.env), token)).result : null
  if (!auth) return new Response('Unauthorized', { status: 401 })

  const role = await resolveDocsYjsRole(c.env, docId, auth.userId)
  if (!role) return new Response('Forbidden', { status: 403 })

  // Identity is re-applied from the verified JWT by
  // `authenticatedRoomRequest`, which also strips anything the client sent
  // on the URL or in headers. The YjsRoom DO uses `userName` to populate
  // the awareness "user" field that drives collaboration carets; without
  // it every label reads "Anonymous". `role` is this document's own ACL
  // decision, not the app-wide role.
  const roomRequest = authenticatedRoomRequest(c.req.raw, auth, { role })

  const stub = c.env.YJS_ROOMS.get(c.env.YJS_ROOMS.idFromName(docId))
  return stub.fetch(roomRequest)
})

app.get(
  '/ws/canvas/:docId',
  wsRoute(
    (env) => env.CANVAS_ROOMS,
    async (auth, env) => ({ role: await appRole(env, auth.userId) }),
  ),
)

// Name/email/avatar are forwarded by `authenticatedRoomRequest` from the
// verified JWT, so presence needs no extra identity of its own.
app.get('/ws/presence/:scopeId', wsRoute((env) => env.PRESENCE_ROOMS))

// ---------------------------------------------------------------------------
// Server actions
// ---------------------------------------------------------------------------

app.post('/api/actions/:name', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)
  const name = c.req.param('name')
  const action = lookupOwn(actions, name)
  if (typeof action !== 'function') return c.json({ error: 'Action not found' }, 404)
  const params = await c.req.json<Record<string, unknown>>()
  const callerJwt = c.req.header('Authorization')!.slice(7)
  const tools = createActionTools(c.env, {
    userId: auth.userId,
    callerJwt,
    integrations,
    roomId: SCOPE_ID,
  })
  // Inject verified identity claims so actions can trust them without a
  // round-trip to the (WS-written, possibly not-yet-created) users row.
  // Spread first so a client-supplied `authEmail` can never override the
  // verified value.
  const authedParams = { ...params, authEmail: auth.claims.email ?? null }
  const result = await action({ userId: auth.userId, params: authedParams, tools, env: c.env, callerJwt })
  return c.json(result as unknown as Record<string, unknown>)
})

// ---------------------------------------------------------------------------
// AI chat — multi-turn tool-use via Vercel AI SDK + DeepSpace proxy
// ---------------------------------------------------------------------------

app.post('/api/ai/chat', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)

  const { messages } = await c.req.json<{ messages: Array<{ role: string; content: string }> }>()
  if (!Array.isArray(messages) || messages.length === 0) {
    return c.json({ error: 'messages array is required' }, 400)
  }

  const jwt = c.req.header('Authorization')!.slice(7)

  const anthropic = createDeepSpaceAI(c.env, 'anthropic', { authToken: jwt })

  // Read-only tools that execute against the app's RecordRoom DO. This is a
  // user-facing read path (no X-App-Action header) so the AI only sees
  // records the real caller is allowed to see.
  const stub = c.env.RECORD_ROOMS.get(c.env.RECORD_ROOMS.idFromName(SCOPE_ID))
  const tools = buildReadOnlyTools(async (toolName, params) => {
    const res = await stub.fetch(new Request('https://internal/api/tools/execute', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Id': auth.userId,
      },
      body: JSON.stringify({ tool: toolName, params }),
    }))
    return res.json()
  })

  // The model id and the output budget both come from `src/ai/models.ts`.
  // Never inline either here: a retired literal is a provider 404 that only
  // shows up when a user opens the assistant, and an unset budget makes the
  // proxy reserve credit against the model's 128k ceiling.
  const result = streamText({
    model: anthropic(DOCS_ASSISTANT_MODEL_ID),
    instructions: buildSystemPrompt(c.env.APP_NAME, schemas),
    messages: messages as ModelMessage[],
    tools,
    maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
    stopWhen: isStepCount(5),
    onError: ({ error }) => {
      console.error('[ai-chat] streamText error:', error)
    },
  })

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({
      stream: result.stream,
      onError: (error) => {
        console.error('[ai-chat] response error:', error)
        return error instanceof Error ? error.message : String(error)
      },
    }),
  })
})

// ---------------------------------------------------------------------------
// Scoped R2 files → platform-worker
// ---------------------------------------------------------------------------

app.all('/api/files/*', async (c) => {
  const auth = await resolveAuth(c.req.raw, c.env)

  // Nothing in this app stores or reads a scoped R2 file — no useR2Files, no
  // upload, no stored file URL rendered anywhere — so there is no public read
  // to serve and the whole mount requires a verified JWT: reads, listing,
  // uploads and deletes alike.
  if (!auth) return c.json({ error: 'Unauthorized' }, 401)

  const url = new URL(c.req.url)

  // A verified identity is not enough on its own: the platform resolves
  // scope 'app' to `apps/<resourceId>/`, scope 'self' to a strict descendant
  // of it, and admits keys with `key.startsWith(prefix)`. See
  // src/lib/file-proxy-scope.ts for why that lets one signed-in user reach
  // another's files and what this refuses.
  if (reachesUserNamespace(url.pathname, url.searchParams)) {
    return c.json({ error: 'Access denied: key belongs to a private scope' }, 403)
  }

  const platformUrl = new URL(c.req.url)
  platformUrl.pathname = url.pathname.replace('/api/files', '/internal/files')

  const headers = new Headers(c.req.raw.headers)
  // Strip any caller-supplied identity before setting our own. Only a
  // JWT-derived userId may reach the platform-worker — otherwise an
  // unauthenticated caller could send `x-user-id: <victim>` with `?scope=self`
  // and the platform would resolve, and let it mutate, the victim's prefix.
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  headers.set('x-user-id', auth.userId)

  const resp = await platformWorkerFetch(
    c.env,
    new Request(platformUrl.toString(), {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
    }),
  )

  // Rewrite URLs in JSON responses to use the app's origin
  const contentType = resp.headers.get('content-type') ?? ''
  if (contentType.includes('application/json') && c.req.method !== 'HEAD') {
    const body = (await resp.json()) as Record<string, unknown>
    const rewriteUrl = (u: string) => u.replace(/^https?:\/\/[^/]+/, url.origin)
    if (typeof body.url === 'string') body.url = rewriteUrl(body.url)
    if (Array.isArray(body.files)) {
      for (const f of body.files as Array<Record<string, unknown>>) {
        if (typeof f.url === 'string') f.url = rewriteUrl(f.url)
      }
    }
    return c.json(body, resp.status as ContentfulStatusCode)
  }

  return new Response(resp.body, { status: resp.status, headers: resp.headers })
})

// ---------------------------------------------------------------------------
// Same-origin browser proxy for authenticated DeepSpace billing hooks.
// ---------------------------------------------------------------------------

app.all('/_deepspace/*', async (c) => {
  const url = new URL(c.req.url)
  const method = c.req.method
  const allowed = BROWSER_PROXY_ROUTES.some(
    (route) => route.method === method && route.path === url.pathname,
  )
  if (!allowed) return c.json({ error: 'not_found' }, 404)

  const auth = await resolveAuth(c.req.raw, c.env)
  const userId = auth?.userId
  if (!userId) return c.json({ error: 'unauthorized' }, 401)

  const forwardedParams = new URLSearchParams(url.search)
  forwardedParams.set('appId', c.env.DEEPSPACE_APP_ID)
  const queryString = forwardedParams.toString()
  const apiPath =
    url.pathname.replace('/_deepspace/', '/api/') + (queryString ? `?${queryString}` : '')

  const headers = new Headers(c.req.raw.headers)
  headers.delete('x-user-id')
  reassertAppIdentity(headers, c.env)
  headers.set('x-user-id', userId)

  return apiWorkerFetch(c.env, apiPath, {
    method,
    headers,
    body: ['GET', 'HEAD'].includes(method) ? undefined : c.req.raw.body,
  })
})

// ---------------------------------------------------------------------------
// Static assets (SPA fallback) — keep last
// ---------------------------------------------------------------------------

// An unmatched API call, with any method, is a JSON 404 and never the app shell.
app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404))

app.get('*', async (c) => {
  const response = await c.env.ASSETS.fetch(c.req.raw)
  if (response.status !== 404) return response

  // A missing file is a real 404; anything else is a client route.
  const url = new URL(c.req.url)
  const lastSegment = url.pathname.slice(url.pathname.lastIndexOf('/') + 1)
  if (lastSegment.includes('.') || isPlatformReservedPath(url.pathname)) {
    return c.json({ error: 'not_found' }, 404)
  }
  url.pathname = '/'
  return c.env.ASSETS.fetch(new Request(url.toString(), c.req.raw))
})

app.onError(workerErrorHandler('error'))

export default app
