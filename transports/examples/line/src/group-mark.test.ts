/**
 * Contract 0.3 inbound marks, driven through the real server over MCP in a certificate run (stand-in
 * secret, no network): a group message carries groupId, a one-to-one message does not, a file with no
 * message id never writes its name into content, and `forwarded` is never set (forward_mark: none).
 * Run: npx tsx --test src/group-mark.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SECRET = 'stand-in-secret'
const FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..')

async function connect() {
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', 'src/server.ts'],
    cwd: FOLDER,
    stderr: 'ignore',
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      TRANSPORT_CONFORMANCE: '1',
      LINE_CHANNEL_SECRET: SECRET,
      LINE_CHANNEL_ACCESS_TOKEN: 'stand-in-token',
      LINE_API_BASE: 'http://127.0.0.1:9',
    },
  })
  const client = new Client({ name: 'group-mark-test', version: '0' })
  await client.connect(transport)
  return client
}

function knock(events: unknown[]) {
  const body = Buffer.from(JSON.stringify({ events }))
  const sig = createHmac('sha256', SECRET).update(body).digest('base64')
  return { method: 'POST', path: '/line', headers: { 'x-line-signature': sig }, bodyB64: body.toString('base64') }
}

async function drainAfterKnock(events: unknown[]) {
  const client = await connect()
  try {
    await client.callTool({ name: 'transport/webhook', arguments: knock(events) as never })
    const res = (await client.callTool({ name: 'transport/drain', arguments: {} })) as { content: Array<{ text: string }> }
    return (JSON.parse(res.content[0]!.text) as { messages: Array<Record<string, unknown>> }).messages
  } finally {
    await client.close()
  }
}

test('group and room messages carry groupId; a direct chat does not; forwarded is never set', async () => {
  const msgs = await drainAfterKnock([
    { type: 'message', timestamp: 1, source: { type: 'user', userId: 'U1' }, message: { id: '1', type: 'text', text: 'direct' } },
    { type: 'message', timestamp: 2, source: { type: 'group', groupId: 'G1', userId: 'U1' }, message: { id: '2', type: 'text', text: 'in group' } },
    { type: 'message', timestamp: 3, source: { type: 'room', roomId: 'R1', userId: 'U1' }, message: { id: '3', type: 'text', text: 'in room' } },
    { type: 'message', timestamp: 4, source: { type: 'group', groupId: 'G1', userId: 'U1' }, message: { type: 'file', fileName: 'secret plan.pdf' } },
  ])
  assert.equal(msgs.length, 4)
  assert.equal(msgs[0]!.groupId, undefined)
  assert.equal(msgs[1]!.groupId, 'G1')
  assert.equal(msgs[2]!.groupId, 'R1')
  assert.equal(msgs[3]!.groupId, 'G1')
  assert.ok(!String(msgs[3]!.content).includes('secret plan'), 'no file name in content')
  for (const m of msgs) assert.equal(m.forwarded, undefined)
})
