// IRIS Grok Bot relay: an OpenAI-style /v1/chat/completions endpoint in front of
// your own Grok Bot. IRIS (through its worker) POSTs here; the relay sends the
// message to the bot and streams the bot's reply back as SSE.
//
// Your Cursor API key stays in this process's environment and the local `bdk serve`
// child it starts (127.0.0.1 only). It is never logged, echoed or sent anywhere else.
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
const MOCK = env.GROKBOT_MOCK === '1'
const PORT = Number(env.PORT || 8787)
const HOST = env.HOST || '127.0.0.1'
const BDK_PORT = Number(env.BDK_PORT || 3100)
const RELAY_TOKEN = (env.RELAY_TOKEN || '').trim()
const API_KEY = (env.CURSOR_API_KEY || '').trim()
const BOTS = (env.GROKBOT_NAMES || '').split(',').map(s => s.trim()).filter(Boolean)
const TURN_MAX_MS = 10 * 60_000   // IRIS gives up on an agent turn after 10 minutes
const KEEPALIVE_MS = 10_000       // IRIS treats 90 s of silence as a dead agent
const MAX_BODY = 512 * 1024

const BDK_TOKEN = crypto.randomBytes(24).toString('hex') // local child only, never leaves this machine

// ── logging: never a secret ────────────────────────────────────────────────
const secrets = () => [API_KEY, RELAY_TOKEN, BDK_TOKEN].filter(s => s.length >= 6)
export function scrub(s) {
  let out = String(s ?? '')
  for (const k of secrets()) out = out.split(k).join('[secret]')
  return out
}
const log = (...a) => console.log(new Date().toISOString(), ...a.map(scrub))

// ── bot backends ───────────────────────────────────────────────────────────
// A backend has ask(name, text) and check(name, waitSeconds); both return
// { status: 'running'|'finished', reply?: string } and throw on failure.
function bdkBackend() {
  const call = async (tool, input, ms) => {
    const r = await fetch(`http://127.0.0.1:${BDK_PORT}/v1/tools/${tool}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BDK_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(ms),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j.ok || j.isError) {
      const msg = j.result?.content?.map?.(c => c?.text).filter(Boolean).join(' ')
        || (typeof j.result === 'string' ? j.result : '') || j.message || j.error?.message || j.error || `bot host answered ${r.status}`
      const clean = scrub(String(msg).replace(/^Tool "[^"]+" failed: /, ''))
      throw Object.assign(new Error(clean), { busy: /still working|nothing was sent/.test(clean) })
    }
    return j.result
  }
  return {
    ask: (agent, message) => call('grokbot__ask', { agent, message, wait_seconds: 0 }, 60_000),
    check: (agent, wait) => call('grokbot__check', { agent, wait_seconds: wait }, 60_000),
  }
}

// No Grok credential needed: answers in two messages, a second apart.
function mockBackend() {
  const turns = new Map()
  return {
    ask: async (agent, message) => {
      turns.set(agent, { at: Date.now(), message })
      return { status: 'running' }
    },
    check: async (agent) => {
      await new Promise(r => setTimeout(r, 200)) // a real check waits; also keeps the event loop free
      const t = turns.get(agent)
      if (!t) return { status: 'finished' }
      const age = Date.now() - t.at
      if (age < 700) return { status: 'running' }
      if (age < 1500 && !t.first) { t.first = true; return { status: 'running', reply: `MOCK-BOT (${agent}) heard: ${t.message.slice(0, 200)}` } }
      if (age < 1500) return { status: 'running' }
      turns.delete(agent)
      return { status: 'finished', reply: 'Second message from the mock bot. Relay is working.' }
    },
  }
}

let backend = null
let bdkChild = null

async function startBackend() {
  if (MOCK) { backend = mockBackend(); return }
  backend = bdkBackend()
  const bin = path.join(HERE, 'node_modules', '.bin', 'bdk')
  bdkChild = spawn(bin, ['serve', '--dir', path.join(HERE, 'bdk'), '--mode', 'single', '--host', '127.0.0.1',
    '--port', String(BDK_PORT), '--bearer-token', BDK_TOKEN, '--no-playground', '--no-schedules'], {
    // The key reaches the child by environment only (never a command line).
    env: Object.fromEntries([
      ...['PATH', 'HOME', 'USER', 'TMPDIR', 'LANG', 'SHELL', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'].filter(k => env[k]).map(k => [k, env[k]]),
      ['CURSOR_API_KEY', API_KEY], ['GROKBOT_NAMES', BOTS.join(',')],
    ]), // everything else (RELAY_TOKEN included) stays out of the child
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const pipe = s => s.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => log('[bot-host]', l)))
  pipe(bdkChild.stdout); pipe(bdkChild.stderr)
  bdkChild.on('exit', code => { log(`bot host exited (${code}); stopping`); process.exit(1) })
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${BDK_PORT}/v1/tools`, { headers: { authorization: `Bearer ${BDK_TOKEN}` }, signal: AbortSignal.timeout(2000) })
      if (r.status < 500) return
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error('the bot host did not start in 90 seconds')
}

// ── HTTP ───────────────────────────────────────────────────────────────────
const sha = s => crypto.createHash('sha256').update(String(s)).digest()
export function authorised(header) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header ?? '').trim())
  return !!m && !!RELAY_TOKEN && crypto.timingSafeEqual(sha(m[1].trim()), sha(RELAY_TOKEN))
}

const send = (res, code, obj) => {
  const b = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), 'cache-control': 'no-store' })
  res.end(b)
}
const fail = (res, code, message, type = 'invalid_request_error') => send(res, code, { error: { message, type } })

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0
    req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const textOf = c => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('') : ''

/** Which configured bot a request means. One bot: any model name reaches it. */
export function pickBot(model, bots = BOTS) {
  if (bots.length === 1) return bots[0]
  const m = String(model ?? '').trim().toLowerCase()
  return bots.find(b => b.toLowerCase() === m) ?? null
}

/** IRIS context lines (system) + the latest thing the wearer said. The bot keeps its own
 *  conversation, so earlier turns are not resent. */
export function messageFor(messages) {
  const list = Array.isArray(messages) ? messages : []
  const sys = list.filter(m => m?.role === 'system').map(m => textOf(m.content).trim()).filter(Boolean)
  const last = [...list].reverse().find(m => m?.role === 'user')
  const user = textOf(last?.content).trim()
  if (!user) return ''
  return sys.length ? `${sys.join('\n')}\n\n${user}` : user
}

const busy = new Set()
const id = () => 'chatcmpl-' + crypto.randomBytes(8).toString('hex')

async function chat(req, res) {
  let body
  try { body = JSON.parse(await readBody(req)) } catch (e) { return fail(res, e?.status === 413 ? 413 : 400, e?.status === 413 ? 'Request too large' : 'Body must be JSON') }
  const bot = pickBot(body?.model)
  if (!bot) return fail(res, 404, `No bot named "${String(body?.model ?? '').slice(0, 80)}". Use one of: ${BOTS.join(', ')}`, 'model_not_found')
  const message = messageFor(body?.messages)
  if (!message) return fail(res, 400, 'No user message in the request')
  if (busy.has(bot)) return fail(res, 409, `${bot} is still working on an earlier message`, 'bot_busy')

  busy.add(bot)
  const t0 = Date.now()
  let first
  try { first = await backend.ask(bot, message) } catch (e) {
    busy.delete(bot)
    log('ask failed', bot, e.message)
    return fail(res, e.busy ? 409 : 502, e.busy ? `${bot} is still working on an earlier message` : `The bot did not accept the message: ${e.message}`.slice(0, 300), e.busy ? 'bot_busy' : 'upstream_error')
  }

  const stream = body?.stream !== false
  const cid = id(), created = Math.floor(t0 / 1000), model = String(body?.model ?? bot)
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: cid, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  let sentAny = false, whole = ''
  let ka = null, closed = false
  res.on('close', () => { closed = true })
  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive' })
    res.write(chunk({ role: 'assistant', content: '' }))
    ka = setInterval(() => { if (!closed) res.write(': keepalive\n\n') }, KEEPALIVE_MS)
  }
  const emit = text => {
    if (!text) return
    const piece = (sentAny ? '\n\n' : '') + text
    sentAny = true; whole += piece
    if (stream && !closed) res.write(chunk({ content: piece }))
  }

  let status = first?.status, error = null
  try {
    emit(first?.reply)
    const deadline = t0 + TURN_MAX_MS
    let empty = 0
    // Keeps draining even if IRIS hung up, so the bot's turn is read to the end and the next message starts clean.
    while (status === 'running' && Date.now() < deadline) {
      const r = await backend.check(bot, empty > 0 && empty % 3 === 0 ? 5 : 2)
      status = r?.status
      empty = r?.reply ? 0 : empty + 1
      emit(r?.reply)
    }
  } catch (e) { error = scrub(e.message) } finally {
    clearInterval(ka); busy.delete(bot)
  }
  log('turn', bot, status, `${whole.length} chars`, `${Date.now() - t0} ms`, error ? `error: ${error}` : '')

  if (stream) {
    if (closed) return
    if (error && !sentAny) res.write(chunk({ content: `[${bot} could not answer: ${error}]` }))
    res.write(chunk({}, 'stop')); res.write('data: [DONE]\n\n'); return res.end()
  }
  if (error && !sentAny) return fail(res, 502, `The bot did not answer: ${error}`.slice(0, 300), 'upstream_error')
  send(res, 200, { id: cid, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: whole }, finish_reason: 'stop' }] })
}

export function handler(req, res) {
  const url = new URL(req.url, 'http://x')
  const p = url.pathname.replace(/\/+$/, '')
  if (!p.startsWith('/v1/')) return fail(res, 404, 'Not found', 'not_found')
  if (!authorised(req.headers.authorization)) return fail(res, 401, 'Missing or wrong token', 'authentication_error')
  if (req.method === 'GET' && p === '/v1/models') {
    return send(res, 200, { object: 'list', data: BOTS.map(b => ({ id: b, object: 'model', created: 0, owned_by: 'grokbot' })) })
  }
  if (req.method === 'POST' && p === '/v1/chat/completions') {
    return chat(req, res).catch(e => { log('error', e?.message); if (!res.headersSent) fail(res, 500, 'Relay error', 'server_error'); else res.end() })
  }
  return fail(res, 404, 'Not found', 'not_found')
}

export async function main() {
  const problems = []
  if (RELAY_TOKEN.length < 16) problems.push('RELAY_TOKEN must be set to at least 16 characters (your own secret; IRIS sends it as the token).')
  if (!BOTS.length) problems.push('GROKBOT_NAMES must list your bot, spelled exactly as in the Grok Bot app (comma separated for several).')
  if (!MOCK && !API_KEY) problems.push('CURSOR_API_KEY must be set (the Cursor API key of the account that owns your bot).')
  if (problems.length) { console.error('Cannot start:\n- ' + problems.join('\n- ')); process.exit(2) }
  await startBackend()
  const srv = http.createServer(handler)
  srv.requestTimeout = 0; srv.headersTimeout = 30_000
  srv.listen(PORT, HOST, () => log(`relay up on http://${HOST}:${PORT}  bots: ${BOTS.join(', ')}${MOCK ? '  [MOCK: no real bot]' : ''}`))
  const stop = () => { bdkChild?.removeAllListeners('exit'); bdkChild?.kill(); srv.close(); process.exit(0) }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main().catch(e => { console.error(scrub(e.message)); process.exit(1) })
