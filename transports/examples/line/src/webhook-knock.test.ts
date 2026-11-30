/**
 * Stand-in tests for the webhook door handshake and the contract-0.2 test-knock tool, driven over the real
 * MCP wire against the real server process. Run: npx tsx --test src/webhook-knock.test.ts
 *
 * The server runs as a CERTIFICATE run (TRANSPORT_CONFORMANCE=1): no network, no persisted state. A made-up
 * channel secret is set so the signature check is real; the access token is a dummy and LINE's API base points
 * at a closed local port, so nothing can leave the machine.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'stand-in-channel-secret'

const sign = (raw: Buffer): string => createHmac('sha256', SECRET).update(raw).digest('base64')
const b64 = (raw: Buffer): string => raw.toString('base64')

let client: Client

before(async () => {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    TRANSPORT_CONFORMANCE: '1',
    LINE_CHANNEL_SECRET: SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: 'stand-in-token',
    LINE_API_BASE: 'http://127.0.0.1:9',
  }
  if (process.env.HOME) env.HOME = process.env.HOME
  const transport = new StdioClientTransport({ command: 'npx', args: ['tsx', 'src/server.ts'], cwd: FOLDER, env, stderr: 'ignore' })
  client = new Client({ name: 'webhook-knock-test', version: '0.0.0' })
  await client.connect(transport)
})

after(async () => {
  await client?.close()
})

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[] }
  return JSON.parse(r.content[0].text) as Record<string, unknown>
}

const knock = (raw: Buffer, headers: Record<string, string>) =>
  call('transport/webhook', { method: 'POST', path: '/line', headers, bodyB64: b64(raw) })

test('tools: transport/test_knock and transport/webhook are advertised', async () => {
  const names = (await client.listTools()).tools.map((t) => t.name)
  assert.ok(names.includes('transport/test_knock'))
  assert.ok(names.includes('transport/webhook'))
})

test('test_knock in a certificate run: {requested:false, detail:"certificate run"}, at once', async () => {
  const t0 = Date.now()
  assert.deepEqual(await call('transport/test_knock'), { requested: false, detail: 'certificate run' })
  assert.ok(Date.now() - t0 < 5_000)
})

test("a SIGNED knock with empty events (LINE's test knock / Verify button) is accepted 200 and enqueues nothing", async () => {
  const before = await call('transport/health')
  const raw = Buffer.from(JSON.stringify({ destination: 'Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', events: [] }))
  assert.deepEqual(await knock(raw, { 'x-line-signature': sign(raw) }), { status: 200 })
  const after = await call('transport/health')
  assert.equal(after.inboundEnqueued, before.inboundEnqueued, 'a test knock is never a user message')
  const drained = await call('transport/drain', { sinceCursor: null })
  assert.deepEqual(drained.messages, [])
})

test('an UNSIGNED knock is refused 401', async () => {
  const raw = Buffer.from(JSON.stringify({ events: [] }))
  assert.deepEqual(await knock(raw, {}), { status: 401 })
})

test('a knock with a wrong signature is refused 401', async () => {
  const raw = Buffer.from(JSON.stringify({ events: [] }))
  const other = createHmac('sha256', 'not-the-secret').update(raw).digest('base64')
  assert.deepEqual(await knock(raw, { 'x-line-signature': other }), { status: 401 })
})

test('the signature covers the exact raw bytes: a re-serialized body no longer verifies', async () => {
  const raw = Buffer.from('{ "events": [] }')
  const sig = sign(raw)
  assert.deepEqual(await knock(raw, { 'x-line-signature': sig }), { status: 200 })
  assert.deepEqual(await knock(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), { 'x-line-signature': sig }), { status: 401 })
})
