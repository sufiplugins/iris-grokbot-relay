import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOKEN = 'test-token-0123456789abcdef'
const PORT = 18787
const base = `http://127.0.0.1:${PORT}`
let child, out = ''

test.before(async () => {
  child = spawn('node', ['relay.mjs'], { cwd: ROOT, env: { ...process.env, GROKBOT_MOCK: '1', RELAY_TOKEN: TOKEN, GROKBOT_NAMES: 'Scout, Writer', PORT: String(PORT), CURSOR_API_KEY: 'sk-should-never-appear-123456' } })
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  for (let i = 0; i < 50 && !/relay up/.test(out); i++) await new Promise(r => setTimeout(r, 100))
})
test.after(() => child.kill())

const post = (body, token = TOKEN) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })

test('rejects missing and wrong token', async () => {
  assert.equal((await post({ model: 'Scout', messages: [{ role: 'user', content: 'hi' }] }, null)).status, 401)
  assert.equal((await post({ model: 'Scout', messages: [{ role: 'user', content: 'hi' }] }, 'nope')).status, 401)
  assert.equal((await fetch(`${base}/v1/models`)).status, 401)
})

test('/v1/models lists the bots', async () => {
  const r = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } })
  assert.equal(r.status, 200)
  assert.deepEqual((await r.json()).data.map(m => m.id), ['Scout', 'Writer'])
})

test('streams the reply in the shape IRIS parses', async () => {
  const r = await post({ model: 'scout', stream: true, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hello bot' }] })
  assert.match(r.headers.get('content-type'), /event-stream/)
  const txt = await r.text()
  let full = ''
  for (const line of txt.split('\n')) {
    const t = line.trim(); if (!t.startsWith('data:')) continue
    const p = t.slice(5).trim(); if (p === '[DONE]') continue
    full += JSON.parse(p).choices?.[0]?.delta?.content ?? ''
  }
  assert.match(full, /MOCK-BOT \(Scout\) heard: be brief\s+hello bot/)
  assert.match(full, /Relay is working/)
  assert.match(txt, /data: \[DONE\]/)
})

test('single JSON fallback when stream is false', async () => {
  const r = await post({ model: 'Writer', stream: false, messages: [{ role: 'user', content: 'ping' }] })
  const j = await r.json()
  assert.match(j.choices[0].message.content, /MOCK-BOT \(Writer\)/)
})

test('unknown model and empty message are clean errors', async () => {
  assert.equal((await post({ model: 'Other', messages: [{ role: 'user', content: 'x' }] })).status, 404)
  assert.equal((await post({ model: 'Scout', messages: [] })).status, 400)
})

test('a second message to a busy bot gets 409', async () => {
  const a = post({ model: 'Scout', messages: [{ role: 'user', content: 'one' }] })
  await new Promise(r => setTimeout(r, 150))
  assert.equal((await post({ model: 'Scout', messages: [{ role: 'user', content: 'two' }] })).status, 409)
  await (await a).text()
})

test('secrets never appear in the log', () => {
  assert.ok(!out.includes('sk-should-never-appear'))
  assert.ok(!out.includes(TOKEN))
})
