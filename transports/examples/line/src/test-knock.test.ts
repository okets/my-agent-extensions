/**
 * Stand-in tests for the transport/test_knock tool. Run: npx tsx --test src/test-knock.test.ts
 * No network: a fake fetch plays LINE.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestTestKnock, TEST_KNOCK_TIMEOUT_MS } from './test-knock.js'

const SECRET = 'tok-SECRET-123'
const LINE_API = 'https://api.line.me'
const DOOR_HINTS = ['/hook', 'public-host.example', ':4321', 'localhost', '127.0.0.1', 'door.example']

type Route = { status: number; body?: unknown; rawBody?: string } | Error
interface Call { url: string; auth: string; method: string; body: string | undefined; hasSignal: boolean }
function fakeLine(r: Route): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>
    calls.push({ url, auth: h.Authorization, method: String(init.method), body: init.body as string | undefined, hasSignal: init.signal instanceof AbortSignal })
    if (r instanceof Error) throw r
    return new Response(r.rawBody ?? JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const live = (f: typeof fetch, token: string | undefined = SECRET) => requestTestKnock({ certRun: false, apiBase: LINE_API, token, fetchImpl: f })

function assertOnlyLineTestCall(calls: Call[]): void {
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.line.me/v2/bot/channel/webhook/test')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].body, '{}', 'no endpoint field: LINE tests the address it holds')
  assert.equal(calls[0].auth, `Bearer ${SECRET}`)
  assert.ok(calls[0].hasSignal, 'a client timeout is set')
  for (const c of calls) for (const hint of DOOR_HINTS) assert.ok(!c.url.includes(hint), `never knocks on the door (${c.url})`)
}

test('certificate run: answers at once with the contract shape, no network, no secrets', async () => {
  const { fetchImpl, calls } = fakeLine(new Error('must not be called'))
  const a = await requestTestKnock({ certRun: true, apiBase: LINE_API, token: undefined, fetchImpl })
  assert.deepEqual(a, { requested: false, detail: 'certificate run' })
  assert.equal(calls.length, 0)
  // Even holding a token, a certificate run touches nothing.
  const b = await requestTestKnock({ certRun: true, apiBase: LINE_API, token: SECRET, fetchImpl })
  assert.deepEqual(b, { requested: false, detail: 'certificate run' })
  assert.equal(calls.length, 0)
})

test('live: LINE accepts and reports success → requested:true, no detail', async () => {
  const { fetchImpl, calls } = fakeLine({ status: 200, body: { success: true, timestamp: '2026-11-21T12:00:00Z', statusCode: 200, reason: 'OK', detail: '200' } })
  const a = await live(fetchImpl)
  assert.deepEqual(a, { requested: true })
  assertOnlyLineTestCall(calls)
})

test('live: LINE accepts but its knock failed (success:false) → requested:true + LINE reason in plain words', async () => {
  const { fetchImpl, calls } = fakeLine({ status: 200, body: { success: false, timestamp: '2026-11-21T12:00:00Z', statusCode: 0, reason: 'COULD_NOT_CONNECTION', detail: 'Connection refused' } })
  const a = await live(fetchImpl)
  assert.equal(a.requested, true)
  assert.equal(a.detail, "LINE's test knock did not get through: could not connect")
  assertOnlyLineTestCall(calls)
})

test('live: success:false with an error status from the door names the status', async () => {
  const { fetchImpl } = fakeLine({ status: 200, body: { success: false, statusCode: 503, reason: 'ERROR_STATUS_CODE', detail: '503' } })
  const a = await live(fetchImpl)
  assert.deepEqual(a, { requested: true, detail: "LINE's test knock did not get through: my address answered with status 503" })
})

test('live: a 2xx with an unreadable body is still a request LINE took', async () => {
  const { fetchImpl } = fakeLine({ status: 200, rawBody: 'not json' })
  assert.deepEqual(await live(fetchImpl), { requested: true })
})

test('API error: token rejected (401) → requested:false + plain detail, token never in the answer', async () => {
  const { fetchImpl, calls } = fakeLine({ status: 401, body: { message: 'Authentication failed' } })
  const a = await live(fetchImpl)
  assert.equal(a.requested, false)
  assert.match(a.detail!, /LINE rejected my access token/)
  assert.ok(!JSON.stringify(a).includes(SECRET))
  assertOnlyLineTestCall(calls)
})

test('API error: 403 / 429 / 5xx → requested:false with the cause named', async () => {
  assert.match((await live(fakeLine({ status: 403 }).fetchImpl)).detail!, /refused the request \(error 403\)/)
  assert.match((await live(fakeLine({ status: 429 }).fetchImpl)).detail!, /limiting requests.*429/)
  const a = await live(fakeLine({ status: 502 }).fetchImpl)
  assert.equal(a.requested, false)
  assert.match(a.detail!, /servers were not available \(error 502\)/)
})

test('API error: network failure and timeout → requested:false, never a throw', async () => {
  const net = await live(fakeLine(new TypeError('fetch failed')).fetchImpl)
  assert.deepEqual(net, { requested: false, detail: "couldn't ask LINE to send a test knock: LINE's servers could not be reached" })
  const e = new Error('timed out'); e.name = 'TimeoutError'
  const slow = await live(fakeLine(e).fetchImpl)
  assert.equal(slow.requested, false)
  assert.match(slow.detail!, /did not answer in time/)
})

test('no access token in a live run → requested:false, no network', async () => {
  const { fetchImpl, calls } = fakeLine(new Error('must not be called'))
  const a = await requestTestKnock({ certRun: false, apiBase: LINE_API, token: undefined, fetchImpl })
  assert.equal(a.requested, false)
  assert.match(a.detail!, /no LINE channel access token/)
  assert.equal(calls.length, 0)
})

test('the client timeout stays under the framework 15 s tool timeout', () => {
  assert.ok(TEST_KNOCK_TIMEOUT_MS < 15_000)
  assert.ok(TEST_KNOCK_TIMEOUT_MS >= 10_000)
})
